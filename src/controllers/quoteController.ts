import { StatusCodes } from "http-status-codes";
import mongoose from "mongoose";
import { z } from "zod";
import { BadRequestError, NotFoundError } from "../errors/customErrors.js";
import { MiddlewareFn } from "../interfaces/expresstype.js";
import Client from "../models/clientModel.js";
import Site from "../models/siteModel.js";
import Company from "../models/company.js";
import User from "../models/userModel.js";
import Quote from "../models/quoteModel.js";
import { generateQuotePdf } from "../utils/quotePdf.js";
import { resolveQuoteTemplate } from "../utils/resolveInvoiceTemplate.js";
import { fetchImageBuffer } from "../utils/fetchImageBuffer.js";
import { sendQuoteEmail, sendQuoteResponseNotice, sendQuoteThankYouEmail } from "../utils/mailTemplates.js";
import { calculateVat, round2 } from "../services/invoice/calculations.js";
import { createQuoteResponseToken, hashQuoteResponseToken } from "../utils/tokenUtils.js";
import { convertLeadToClient } from "../services/leadConversionService.js";
import { createDepositInvoice } from "../services/invoice/createDepositInvoice.js";
import { sendInvoiceNow } from "./invoiceController.js";
import { buildClientSnapshot } from "../utils/buildClientSnapshot.js";
import { notifyClientAccount } from "../utils/notifyClient.js";
import { getEffectiveQuoteStatus, quoteStatusFilter, type QuoteExpiryContext } from "../utils/quoteExpiry.js";

// Same escaping precedent as invoiceController/clientController's search.
const escapeRegExp = (input: string): string => input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const parseOrThrow = <T>(schema: z.ZodSchema<T>, body: unknown): T => {
    try {
        return schema.parse(body);
    } catch (err) {
        if (err instanceof z.ZodError) {
            const message = err.issues
                .map(issue => `${issue.path.join(".") || "value"}: ${issue.message}`)
                .join("; ");
            throw new BadRequestError(message);
        }
        throw err;
    }
};

// Same find-or-create-by-name resolution as invoiceController's resolveClient
// — a quote is very often the first document ever sent to a prospect, who
// may not exist as a Client record yet. Accepts either a real Client id or a
// free-text name.
const resolveClient = async (input: string, companyId: mongoose.Types.ObjectId, createdBy: string) => {
    const trimmed = input.trim();
    if (!trimmed) throw new BadRequestError("Client is required.");

    if (mongoose.Types.ObjectId.isValid(trimmed)) {
        const byId = await Client.findOne({ _id: trimmed, company: companyId, isDeleted: false });
        if (byId) {
            // Quotes are the one place a lead AND a client are both valid
            // (see leadController.ts) — only a lost opportunity is rejected,
            // since it needs an explicit restore first.
            if (byId.lifecycle === "lost") {
                throw new BadRequestError("This lead was marked lost — restore it before sending a quote.");
            }
            return byId;
        }
    }

    const safe = escapeRegExp(trimmed);
    let client = await Client.findOne({
        company: companyId,
        name: { $regex: `^${safe}$`, $options: "i" },
        lifecycle: { $ne: "lost" },
        isDeleted: false,
    });

    // Unknown name, no existing record — a quote is very often the first
    // thing ever sent to a prospect, so this naturally creates a new lead
    // (the schema's own lifecycle default) rather than a client.
    if (!client) {
        client = await Client.create({ name: trimmed, company: companyId, createdBy });
    }

    return client;
};

// Sites belong to exactly one Client — never trusted without that scoping,
// same reasoning as jobController's resolveJobSite.
const resolveSite = async (
    siteId: string | undefined,
    companyId: mongoose.Types.ObjectId,
    clientDoc: InstanceType<typeof Client>
) => {
    if (!siteId) return null;
    if (!mongoose.Types.ObjectId.isValid(siteId)) throw new BadRequestError("Invalid site id.");

    const site = await Site.findOne({ _id: siteId, company: companyId, client: clientDoc._id, isDeleted: false });
    if (!site) throw new BadRequestError("Site not found.");

    return site;
};

// Unlike Job's buildSiteSnapshot, Quote has no top-level address fields of
// its own, so the site's address rides along here too.
const buildSiteSnapshot = (site: InstanceType<typeof Site>) => ({
    name: site.name,
    contact: {
        name: site.contact?.name ?? "",
        phone: site.contact?.phone ?? "",
        email: site.contact?.email ?? "",
    },
    address: site.address,
    accessInstructions: site.accessInstructions ?? "",
    parkingInstructions: site.parkingInstructions ?? "",
});

const quoteItemInputSchema = z
    .object({
        description: z.string().trim().min(1, "Description is required"),
        quantity: z.number().min(0).default(1),
        unitPrice: z.number().min(0, "Unit price can't be negative"),
    })
    .strict();

const createQuoteSchema = z
    .object({
        client: z.string().min(1, "Client is required"),
        site: z.string().optional(),
        title: z.string().trim().min(1, "Title is required"),
        description: z.string().optional(),
        chargeType: z.enum(["hourly", "fixed"]),
        chargeRate: z.number().min(0).optional(),
        chargeAmount: z.number().min(0).optional(),
        items: z.array(quoteItemInputSchema).min(1, "Add at least one item"),
        taxRate: z.number().min(0).max(100).optional(),
        validUntil: z.string().min(1, "Valid-until date is required"),
        notes: z.string().optional(),
        terms: z.string().optional(),
        sendThankYouEmailOnAccept: z.boolean().optional(),
        thankYouMessage: z.string().trim().max(1000, "Keep it under 1000 characters").optional(),
    })
    .strict();

const updateQuoteSchema = createQuoteSchema.partial().strict();

// amount/subtotal/taxAmount/total are always server-computed — never
// trusted raw off a request body (same principle as Invoice).
const buildQuoteItems = (input: z.infer<typeof quoteItemInputSchema>[]) =>
    input.map(it => {
        const quantity = it.quantity ?? 1;
        return {
            description: it.description,
            quantity,
            unitPrice: it.unitPrice,
            amount: round2(quantity * it.unitPrice),
        };
    });

// Exported for createQuoteFromLeadIntake.ts — same reasoning as
// buildClientSnapshot above.
export const computeTotals = (items: { amount: number }[], taxRate: number) => {
    const subtotal = round2(items.reduce((sum, it) => sum + it.amount, 0));
    const taxAmount = calculateVat(subtotal, taxRate);
    const total = round2(subtotal + taxAmount);
    return { subtotal, taxAmount, total };
};

// Based on the highest existing quote number for this company, not a
// count — a count-based scheme (the original version of this function)
// collides as soon as any quote is deleted (deleteQuote allows deleting
// drafts outright), since the count then undershoots numbers already in
// use by surviving quotes above the gap. Sorting by quoteNumber as a
// string is safe here because every number is zero-padded to the same
// width, so lexicographic order matches numeric order.
export const nextQuoteNumber = async (companyId: mongoose.Types.ObjectId, attempt = 0): Promise<string> => {
    const latest = await Quote.findOne({ company: companyId }).sort({ quoteNumber: -1 }).select("quoteNumber").lean();
    const latestNum = latest ? parseInt(latest.quoteNumber.replace(/^QT-/, ""), 10) || 0 : 0;
    return `QT-${String(latestNum + 1 + attempt).padStart(4, "0")}`;
};

// Exported for leadController.ts's sendLeadQuote, which returns a quote it
// built the same way this controller's own handlers do.
export const serializeQuote = (q: any, now = new Date()) => ({
    ...q,
    // `client` is overridden to the display name (matches Invoice's own
    // serializeInvoice convention) — clientId carries the real ObjectId
    // alongside it, additive, for the one place that actually needs it:
    // CreateJob.tsx's quote-prefill flow (see the accepted-quote → job
    // brief). `site` was never overridden — it's already a raw id.
    client: q.clientSnapshot?.name ?? "",
    clientId: q.client ? String(q.client) : null,
    site: q.site ? String(q.site) : null,
    status: getEffectiveQuoteStatus(q, now),
});

// GET /quotes?search=&status=&sort=&page=
export const getAllQuotes: MiddlewareFn = async (req, res) => {
    const {
        search, status, sort = "createdAt_desc", page = "1", limit = "20", client,
    } = req.query as Record<string, string | undefined>;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit ?? "20", 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());
    const match: Record<string, any> = { company: companyId, isDeleted: false };
    const now = new Date();

    if (status && status !== "all") {
        if (["draft", "sent", "viewed", "accepted", "declined", "expired", "cancelled"].includes(status)) {
            match.$and = [quoteStatusFilter(status, now)];
        }
    }

    if (client) {
        if (!mongoose.Types.ObjectId.isValid(client)) throw new BadRequestError("Invalid client id.");
        match.client = new mongoose.Types.ObjectId(client);
    }

    if (search?.trim()) {
        const safe = escapeRegExp(search.trim());
        match.$or = [
            { quoteNumber: { $regex: safe, $options: "i" } },
            { title: { $regex: safe, $options: "i" } },
            { "clientSnapshot.name": { $regex: safe, $options: "i" } },
        ];
    }

    const SORT_OPTIONS: Record<string, Record<string, 1 | -1>> = {
        createdAt_desc: { createdAt: -1 },
        createdAt_asc: { createdAt: 1 },
        validUntil_asc: { validUntil: 1 },
        validUntil_desc: { validUntil: -1 },
        total_desc: { total: -1 },
        total_asc: { total: 1 },
    };

    const [quotes, total] = await Promise.all([
        Quote.find(match)
            .sort(SORT_OPTIONS[sort ?? "createdAt_desc"] ?? SORT_OPTIONS.createdAt_desc)
            .skip(skip)
            .limit(limitNum)
            .lean(),
        Quote.countDocuments(match),
    ]);

    res.status(StatusCodes.OK).json({
        success: true,
        quotes: quotes.map(quote => serializeQuote(quote, now)),
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
    });
};

export const getQuote: MiddlewareFn = async (req, res) => {
    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());
    const id = req.params.id as string;
    if (!mongoose.Types.ObjectId.isValid(id)) throw new NotFoundError("Quote not found.");

    const quote = await Quote.findOne({ _id: id, company: companyId, isDeleted: false }).lean();
    if (!quote) throw new NotFoundError("Quote not found.");

    res.status(StatusCodes.OK).json({ success: true, quote: serializeQuote(quote) });
};

export const createQuote: MiddlewareFn = async (req, res) => {
    const data = parseOrThrow(createQuoteSchema, req.body);
    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());

    // Checked explicitly here (with a clean 400) rather than relying solely
    // on the model's pre("validate") hook, which throws a bare Error that
    // falls through to a 500 — see quoteModel.ts's comment on that hook.
    if (data.chargeType === "fixed" && (!data.chargeAmount || data.chargeAmount <= 0)) {
        throw new BadRequestError("Enter a charge amount for a fixed-price quote.");
    }
    if (data.chargeType === "hourly" && (!data.chargeRate || data.chargeRate <= 0)) {
        throw new BadRequestError("Enter an hourly rate for an hourly quote.");
    }

    const [client, company] = await Promise.all([
        resolveClient(data.client, companyId, req.user.user_id.toString()),
        Company.findById(companyId).select("currency"),
    ]);
    const site = await resolveSite(data.site, companyId, client);

    const items = buildQuoteItems(data.items);
    const taxRate = data.taxRate ?? 0;
    const { subtotal, taxAmount, total } = computeTotals(items, taxRate);

    let quote;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            quote = await Quote.create({
                company: companyId,
                createdBy: req.user.user_id,
                quoteNumber: await nextQuoteNumber(companyId, attempt),
                client: client._id,
                clientSnapshot: buildClientSnapshot(client),
                site: site?._id ?? null,
                siteSnapshot: site ? buildSiteSnapshot(site) : undefined,
                title: data.title,
                description: data.description ?? "",
                chargeType: data.chargeType,
                chargeRate: data.chargeRate ?? 0,
                chargeAmount: data.chargeAmount ?? 0,
                items,
                subtotal,
                taxRate,
                taxAmount,
                total,
                currency: company?.currency ?? "GBP",
                validUntil: new Date(data.validUntil),
                notes: data.notes ?? "",
                terms: data.terms ?? "",
                sendThankYouEmailOnAccept: data.sendThankYouEmailOnAccept ?? true,
                thankYouMessage: data.thankYouMessage ?? "",
            });
            break;
        } catch (err: any) {
            // Duplicate quoteNumber (race with another concurrent create) —
            // retry with the next number rather than failing the request.
            if (err?.code === 11000 && attempt < 2) continue;
            throw err;
        }
    }

    res.status(StatusCodes.CREATED).json({ success: true, quote: serializeQuote(quote!.toObject()) });
};

// Restricted to drafts, same rationale as Invoice's updateInvoice — a sent
// quote being silently rewritten would invalidate what the client already
// saw (or already responded to).
export const updateQuote: MiddlewareFn = async (req, res) => {
    const data = parseOrThrow(updateQuoteSchema, req.body);
    if (Object.keys(data).length === 0) {
        throw new BadRequestError("No valid fields provided.");
    }

    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());
    const quote = await Quote.findOne({ _id: req.params.id, company: companyId, isDeleted: false });
    if (!quote) throw new NotFoundError("Quote not found.");

    if (quote.status !== "draft") {
        throw new BadRequestError("Only draft quotes can be edited — cancel and recreate instead.");
    }

    if (data.client !== undefined) {
        const client = await resolveClient(data.client, companyId, req.user.user_id.toString());
        quote.client = client._id;
        quote.clientSnapshot = buildClientSnapshot(client) as any;

        // The previously-selected site belongs to the OLD client — carrying
        // it forward would leave siteSnapshot pointing at a site that has
        // nothing to do with the new clientSnapshot. Cleared unless a new
        // site is explicitly provided in the same request.
        if (data.site === undefined) {
            quote.site = null as any;
            (quote as any).siteSnapshot = undefined;
        }
    }

    if (data.site !== undefined) {
        const clientDoc = await Client.findOne({ _id: quote.client, company: companyId, isDeleted: false });
        if (!clientDoc) throw new BadRequestError("Quote's client could not be found.");
        const site = await resolveSite(data.site, companyId, clientDoc);
        quote.site = (site?._id ?? null) as any;
        (quote as any).siteSnapshot = site ? buildSiteSnapshot(site) : undefined;
    }

    if (data.title !== undefined) quote.title = data.title;
    if (data.description !== undefined) quote.description = data.description;
    if (data.notes !== undefined) quote.notes = data.notes;
    if (data.terms !== undefined) quote.terms = data.terms;
    if (data.sendThankYouEmailOnAccept !== undefined) quote.sendThankYouEmailOnAccept = data.sendThankYouEmailOnAccept;
    if (data.thankYouMessage !== undefined) quote.thankYouMessage = data.thankYouMessage;
    if (data.validUntil !== undefined) quote.validUntil = new Date(data.validUntil);
    if (data.chargeType !== undefined) quote.chargeType = data.chargeType;
    if (data.chargeRate !== undefined) quote.chargeRate = data.chargeRate;
    if (data.chargeAmount !== undefined) quote.chargeAmount = data.chargeAmount;

    if (quote.chargeType === "fixed" && (!quote.chargeAmount || quote.chargeAmount <= 0)) {
        throw new BadRequestError("Enter a charge amount for a fixed-price quote.");
    }
    if (quote.chargeType === "hourly" && (!quote.chargeRate || quote.chargeRate <= 0)) {
        throw new BadRequestError("Enter an hourly rate for an hourly quote.");
    }

    if (data.items !== undefined) {
        quote.items = buildQuoteItems(data.items) as any;
    }
    if (data.items !== undefined || data.taxRate !== undefined) {
        const taxRate = data.taxRate ?? quote.taxRate ?? 0;
        const { subtotal, taxAmount, total } = computeTotals(quote.items as any, taxRate);
        quote.taxRate = taxRate;
        quote.subtotal = subtotal;
        quote.taxAmount = taxAmount;
        quote.total = total;
    }

    // .save() (not findByIdAndUpdate) so the pre("validate") consistency
    // hook actually runs on this edit — see quoteModel.ts's warning comment.
    await quote.save();

    res.status(StatusCodes.OK).json({ success: true, quote: serializeQuote(quote.toObject()) });
};

export const deleteQuote: MiddlewareFn = async (req, res) => {
    const companyId = req.user.company_id;
    const quote = await Quote.findOne({ _id: req.params.id, company: companyId, isDeleted: false });
    if (!quote) throw new NotFoundError("Quote not found.");

    // Only a draft can be deleted outright — a sent quote must be cancelled
    // instead, same split as Invoice's deleteInvoice/cancelInvoiceHandler.
    if (quote.status !== "draft") {
        throw new BadRequestError("Only draft quotes can be deleted — cancel a sent quote instead.");
    }

    quote.isDeleted = true;
    await quote.save();

    res.status(StatusCodes.OK).json({ success: true, msg: "Quote deleted." });
};

// Shared by sendQuoteHandler and downloadQuotePdf so a manager's "preview"
// download is built from the exact same code path as the one actually
// emailed — see buildInvoicePdfDocument's identical comment in
// invoiceController.ts for the persistTemplate reasoning.
export async function buildQuotePdfDocument(
    quote: InstanceType<typeof Quote>,
    companyId: mongoose.Types.ObjectId,
    opts: { persistTemplate: boolean; explicitTemplateId?: string }
) {
    const company = await Company.findById(companyId).select("name phone logo").lean();
    const companyName = company?.name ?? "OnClockly";
    const logoBuffer = await fetchImageBuffer(company?.logo?.url);

    const addr = quote.clientSnapshot?.address;
    const clientAddress = addr
        ? [addr.line1, addr.line2, addr.city, addr.county, addr.postcode, addr.country].filter(Boolean).join(", ")
        : undefined;

    // An explicit choice (the send-time template picker) always re-resolves
    // and can override an already-locked snapshot — e.g. picking a
    // different look on resend. With no explicit choice, an already-locked
    // snapshot is reused as-is (the normal "sending never silently changes
    // an already-sent look" rule).
    let snapshot = quote.templateSnapshot;
    if (opts.explicitTemplateId || !snapshot?.baseLayout) {
        const resolved = await resolveQuoteTemplate(companyId, opts.explicitTemplateId ?? quote.template?.toString());
        snapshot = resolved.snapshot;
        if (opts.persistTemplate) {
            quote.template = resolved.templateId as any;
            quote.templateSnapshot = resolved.snapshot as any;
            await quote.save();
        }
    }

    return generateQuotePdf({
        quoteNumber: quote.quoteNumber,
        companyName,
        companyPhone: company?.phone || undefined,
        clientName: quote.clientSnapshot?.name ?? "",
        clientAddress: clientAddress || undefined,
        clientVatNumber: quote.clientSnapshot?.vatNumber || undefined,
        title: quote.title,
        description: quote.description || undefined,
        issueDate: (quote as any).createdAt ?? new Date(),
        validUntil: quote.validUntil,
        items: quote.items.map(it => ({
            description: it.description,
            quantity: it.quantity,
            unitPrice: it.unitPrice,
            amount: it.amount,
        })),
        subtotal: quote.subtotal,
        taxRate: quote.taxRate ?? 0,
        taxAmount: quote.taxAmount ?? 0,
        total: quote.total,
        currency: quote.currency,
        notes: quote.notes,
        terms: quote.terms,
        logoBuffer,
        template: snapshot?.baseLayout
            ? {
                baseLayout: snapshot.baseLayout as "modern" | "classic" | "minimal",
                accentColor: snapshot.accentColor ?? "#1E3A5F",
                font: (snapshot.font ?? "Helvetica") as "Helvetica" | "Times-Roman" | "Inter",
                logoPosition: (snapshot.logoPosition ?? "top-left") as "top-left" | "top-center" | "top-right",
                showVatBreakdown: snapshot.showVatBreakdown ?? true,
                showPaymentTerms: snapshot.showPaymentTerms ?? true,
                showNotes: snapshot.showNotes ?? true,
            }
            : undefined,
    });
}

// GET /quotes/:id/pdf?template=<id> — preview/download without sending.
// Doesn't lock in a template on an unsent quote, same reasoning as
// downloadInvoicePdf. The optional ?template lets the send-time picker
// preview each candidate template before committing to Send.
export const downloadQuotePdf: MiddlewareFn = async (req, res) => {
    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());
    const quote = await Quote.findOne({ _id: req.params.id, company: companyId, isDeleted: false });
    if (!quote) throw new NotFoundError("Quote not found.");

    const explicitTemplateId = typeof req.query.template === "string" ? req.query.template : undefined;
    const doc = await buildQuotePdfDocument(quote, companyId, { persistTemplate: false, explicitTemplateId });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${quote.quoteNumber}.pdf"`);
    doc.pipe(res);
    doc.end();
};

// Emails the quote (PDF attached) to the client's billing address, generates
// the public response token, and flips draft -> sent in one step.
const sendQuoteSchema = z.object({ template: z.string().optional() }).strict();

// The actual send: builds the PDF, generates/rotates the response token,
// emails it, and flips the quote to "sent". Extracted from the HTTP handler
// below so createQuoteFromLeadIntake.ts's manual-send and auto-send paths
// (leadController.ts, publicQuoteIntakeController.ts) go through the exact
// same code a staff-triggered send does — not a second copy of it.
//
// Covers both the first send (draft -> sent) and a resend (sent/viewed ->
// sent) in one call — a resend always rotates the response token, so a
// stale/lost email link can never be replayed after a fresh one goes out.
// Terminal statuses are rejected with a reason specific enough to act on.
export async function sendQuoteNow(
    quote: InstanceType<typeof Quote>,
    companyId: mongoose.Types.ObjectId,
    opts: { explicitTemplateId?: string } = {}
): Promise<void> {
    if (quote.status === "accepted") throw new BadRequestError("This quote has already been accepted — it can't be resent.");
    if (quote.status === "declined") throw new BadRequestError("This quote was declined. Create a new quote instead of resending it.");
    if (getEffectiveQuoteStatus(quote) === "expired") throw new BadRequestError("This quote has expired. Create a new quote instead of resending it.");
    if (quote.status === "cancelled") throw new BadRequestError("This quote was cancelled and can't be sent.");
    if (quote.status !== "draft" && quote.status !== "sent" && quote.status !== "viewed") {
        throw new BadRequestError("This quote can't be sent in its current state.");
    }

    const billingEmail = quote.clientSnapshot?.billingEmail;
    if (!billingEmail) {
        throw new BadRequestError("This client has no billing email on file — add one before sending.");
    }

    const company = await Company.findById(companyId).select("name phone emailSettings").lean();

    const doc = await buildQuotePdfDocument(quote, companyId, { persistTemplate: true, explicitTemplateId: opts.explicitTemplateId });

    const buffers: Buffer[] = [];
    doc.on("data", chunk => buffers.push(chunk));
    const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
        doc.on("end", () => resolve(Buffer.concat(buffers)));
        doc.on("error", reject);
        doc.end();
    });

    // Rotated every send, including a resend — an old email (lost, bounced,
    // or just superseded) must never keep working once a fresh one goes out.
    const { token, hash, expiresAt } = createQuoteResponseToken();

    await sendQuoteEmail({
        email: billingEmail,
        clientContactName: quote.clientSnapshot?.contactName,
        company: company ?? { name: "OnClockly" },
        quoteNumber: quote.quoteNumber,
        title: quote.title,
        total: quote.total,
        currency: quote.currency,
        validUntil: quote.validUntil,
        responseToken: token,
        pdfBuffer,
    });

    quote.responseTokenHash = hash;
    quote.responseTokenExpiresAt = expiresAt;
    quote.status = "sent";
    quote.sentAt = quote.sentAt ?? new Date();
    quote.lastSentAt = new Date();
    await quote.save();

    void notifyClientAccount({
        clientId: quote.client,
        companyId: companyId,
        permission: "quote:read",
        type: "quote_sent",
        title: "New quote to review",
        body: `${quote.title} — ${quote.currency} ${quote.total.toFixed(2)}`,
    });

    // A quote actually going out is a real stage transition — draft
    // creation isn't. Best-effort: a failed lead-stage bump must never
    // make the (already-sent) quote look like it failed.
    Client.updateOne({ _id: quote.client, lifecycle: "lead" }, { leadStage: "quote_sent" }).catch(err =>
        console.error(`Failed to bump leadStage for quote ${quote._id}:`, err)
    );
}

export const sendQuoteHandler: MiddlewareFn = async (req, res) => {
    const data = parseOrThrow(sendQuoteSchema, req.body);
    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());
    const quote = await Quote.findOne({ _id: req.params.id, company: companyId, isDeleted: false });
    if (!quote) throw new NotFoundError("Quote not found.");

    await sendQuoteNow(quote, companyId, { explicitTemplateId: data.template });

    res.status(StatusCodes.OK).json({ success: true, quote: serializeQuote(quote.toObject()) });
};

const cancelQuoteSchema = z.object({ cancellationReason: z.string().trim().max(1000).optional() }).strict();

// PATCH /quotes/:id/cancel — the agency withdrawing its own quote. Distinct
// from the client declining it (respondToPublicQuote below).
export const cancelQuoteHandler: MiddlewareFn = async (req, res) => {
    const data = parseOrThrow(cancelQuoteSchema, req.body);
    const companyId = new mongoose.Types.ObjectId(req.user.company_id.toString());

    const quote = await Quote.findOne({ _id: req.params.id, company: companyId, isDeleted: false });
    if (!quote) throw new NotFoundError("Quote not found.");
    if (quote.status === "cancelled") throw new BadRequestError("This quote is already cancelled.");
    if (quote.status === "accepted") throw new BadRequestError("An accepted quote can't be cancelled.");

    quote.status = "cancelled";
    quote.cancelledAt = new Date();
    quote.cancelledBy = req.user.user_id as any;
    if (data.cancellationReason !== undefined) quote.cancellationReason = data.cancellationReason;

    await quote.save();

    res.status(StatusCodes.OK).json({ success: true, quote: serializeQuote(quote.toObject()) });
};

// ─────────────────────────────────────────────────────────────
// Public (no auth, token-based) — same recipe as
// invitationController's loadAcceptableInvitation.
// ─────────────────────────────────────────────────────────────

// Looks a quote up by its public token — used by BOTH the view (GET) and
// respond (POST) endpoints. Expiry is derived when viewing/responding;
// an expired public link must not expire a still-valid portal quote.
// Deliberately does NOT reject on status: a client opening the link for an already
// accepted/declined/cancelled quote must still see that outcome rendered
// (see getPublicQuote below), not a bare "invalid link" error. Only
// respondToPublicQuote's assertRespondable actually gates on status.
async function findQuoteByToken(token: unknown) {
    if (!token || typeof token !== "string") {
        throw new BadRequestError("Quote token is required.", "QUOTE_INVALID");
    }

    const hash = hashQuoteResponseToken(token);
    // responseTokenHash has select:false — that only affects the fields a
    // query RETURNS, not what it can filter on, same as Invitation.tokenHash.
    const quote = await Quote.findOne({ responseTokenHash: hash });
    if (!quote) throw new NotFoundError("This quote link is invalid.", "QUOTE_NOT_FOUND");

    return quote;
}

// Gate for the write path only — accepting/declining a quote that's a
// draft, already terminal, or expired must be rejected outright, unlike
// viewing it. Exported for portalController.ts's authenticated
// accept/decline handlers. Public callers additionally check their token.
export function assertRespondable(quote: InstanceType<typeof Quote>, context: QuoteExpiryContext = {}) {
    const status = getEffectiveQuoteStatus(quote, new Date(), context);
    if (status === "draft") throw new BadRequestError("This quote hasn't been sent yet.", "QUOTE_NOT_SENT");
    if (status === "cancelled") throw new BadRequestError("This quote has been cancelled.", "QUOTE_CANCELLED");
    if (status === "accepted") throw new BadRequestError("This quote has already been accepted.", "QUOTE_ACCEPTED");
    if (status === "declined") throw new BadRequestError("This quote has already been declined.", "QUOTE_DECLINED");
    if (status === "expired") throw new BadRequestError("This quote has expired.", "QUOTE_EXPIRED");
}

// GET /quotes/public/:token — the client-facing view. Marks the quote
// "viewed" on first valid open. Succeeds for terminal statuses too, so the
// page can render the actual outcome (accepted/declined/expired/cancelled) instead of a dead
// end. Only client-safe fields go back — no createdBy, no internal
// chargeType/chargeRate/chargeAmount (see quoteModel.ts: those are the
// internal billing basis, never what prints for the client) — and no
// cancellationReason, which is an internal admin note, not a client-facing
// one (unlike declineReason, which the client themselves supplied).
export const getPublicQuote: MiddlewareFn = async (req, res) => {
    const quote = await findQuoteByToken(req.params.token);

    if (getEffectiveQuoteStatus(quote, new Date(), { publicToken: true }) === "sent") {
        quote.status = "viewed";
        quote.viewedAt = quote.viewedAt ?? new Date();
        await quote.save();
    }

    const company = await Company.findById(quote.company).select("name phone").lean();

    res.status(StatusCodes.OK).json({
        success: true,
        quote: {
            quoteNumber: quote.quoteNumber,
            status: getEffectiveQuoteStatus(quote, new Date(), { publicToken: true }),
            title: quote.title,
            description: quote.description,
            client: quote.clientSnapshot,
            site: quote.siteSnapshot,
            items: quote.items,
            subtotal: quote.subtotal,
            taxRate: quote.taxRate,
            taxAmount: quote.taxAmount,
            total: quote.total,
            currency: quote.currency,
            validUntil: quote.validUntil,
            notes: quote.notes,
            terms: quote.terms,
            template: quote.templateSnapshot,
            sentAt: quote.sentAt,
            viewedAt: quote.viewedAt,
            acceptedAt: quote.acceptedAt,
            acceptedBy: quote.acceptedBy,
            declinedAt: quote.declinedAt,
            declinedBy: quote.declinedBy,
            declineReason: quote.declineReason,
        },
        company: company ? { name: company.name, phone: company.phone } : null,
    });
};

const respondSchema = z
    .object({
        action: z.enum(["accept", "decline"]),
        name: z.string().trim().min(1, "Name is required").max(150),
        email: z.string().trim().email("A valid email is required"),
        declineReason: z.string().trim().max(1000).optional(),
    })
    .strict();

// Shared accept/decline mutation + side-effects (status flip, best-effort
// lead-to-client conversion, best-effort deposit invoice, best-effort
// creator/thank-you notifications) — called by both the unauthenticated
// public-token flow below and portalController.ts's authenticated portal
// flow, so neither duplicates this. name/email differ by caller: the
// public form has the visitor re-type them (no real account exists on
// that path); the portal passes the real logged-in User's own fullname/
// email instead of letting them re-type their own identity.
export async function applyQuoteResponse(
    quote: InstanceType<typeof Quote>,
    data: { action: "accept" | "decline"; name: string; email: string; declineReason?: string },
    context: QuoteExpiryContext = {}
) {
    // Recheck after any caller's awaited identity lookup, before the
    // status change or any lead conversion, invoice or email side effect.
    assertRespondable(quote, context);

    if (data.action === "accept") {
        quote.status = "accepted";
        quote.acceptedAt = new Date();
        quote.acceptedBy = { name: data.name, email: data.email };

        // Preferred default per the leads spec: accepting a quote converts
        // the linked lead automatically rather than leaving a manager to do
        // it manually. convertLeadToClient is idempotent, so this is safe
        // even if the link is already a client (nothing to do) — and
        // best-effort: a conversion hiccup must never make the client's own
        // accept action look like it failed to them.
        Client.findById(quote.client)
            .then(linkedClient => {
                if (linkedClient && linkedClient.lifecycle === "lead") {
                    return convertLeadToClient(linkedClient);
                }
            })
            .catch(err => console.error(`Failed to auto-convert lead for quote ${quote._id}:`, err));

        // Only quotes built from a Quote Workflow service with a configured
        // deposit % have depositPercentage > 0 (see createQuoteFromLeadIntake.ts)
        // — every hand-built quote defaults to 0 and is unaffected. Auto-
        // created and auto-sent immediately, not left as a draft: the
        // user's explicit choice was that accepting a quote should
        // immediately request the deposit, not wait on a manager noticing.
        // Independent from the conversion above (not chained to it) since
        // Client._id is stable across the lead->client flip either way.
        // Best-effort for the same reason as the conversion: a billing
        // hiccup must never make the client's own accept action look like
        // it failed.
        if (quote.depositPercentage && quote.depositPercentage > 0) {
            Client.findById(quote.client)
                .then(async billedClient => {
                    if (!billedClient) return;
                    const invoice = await createDepositInvoice({
                        companyId: quote.company as mongoose.Types.ObjectId,
                        createdBy: quote.createdBy as mongoose.Types.ObjectId,
                        client: billedClient,
                        quoteNumber: quote.quoteNumber,
                        quoteTotal: quote.total,
                        percentage: quote.depositPercentage!,
                    });
                    await sendInvoiceNow(invoice, quote.company as mongoose.Types.ObjectId);
                })
                .catch(err => console.error(`Failed to create/send deposit invoice for quote ${quote._id}:`, err));
        }
    } else {
        quote.status = "declined";
        quote.declinedAt = new Date();
        quote.declinedBy = { name: data.name, email: data.email };
        quote.declineReason = data.declineReason ?? "";
    }

    await quote.save();

    // Best-effort — the client's accept/decline must succeed even if this
    // internal notification fails to send.
    const [creator, company] = await Promise.all([
        User.findById(quote.createdBy).select("fullname email").lean(),
        Company.findById(quote.company).select("name emailSettings").lean(),
    ]);
    if (creator?.email) {
        sendQuoteResponseNotice({
            email: creator.email,
            fullname: creator.fullname ?? "there",
            quoteNumber: quote.quoteNumber,
            title: quote.title,
            clientName: quote.clientSnapshot?.name ?? "The client",
            accepted: data.action === "accept",
            declineReason: quote.declineReason || undefined,
            company: company ?? { name: "OnClockly" },
        }).catch(err => console.error("sendQuoteResponseNotice failed:", err));
    }

    // Gated by the checkbox set at creation/edit time — not sent
    // unconditionally. Also best-effort: a failed thank-you email must
    // never make the client's own accept action look like it failed.
    const clientEmail = quote.clientSnapshot?.billingEmail;
    if (data.action === "accept" && quote.sendThankYouEmailOnAccept && clientEmail) {
        sendQuoteThankYouEmail({
            email: clientEmail,
            clientContactName: quote.clientSnapshot?.contactName,
            quoteNumber: quote.quoteNumber,
            title: quote.title,
            company: company ?? { name: "OnClockly" },
            customMessage: quote.thankYouMessage || undefined,
        }).catch(err => console.error("sendQuoteThankYouEmail failed:", err));
    }
}

// POST /quotes/public/:token/respond — the client accepting or declining.
export const respondToPublicQuote: MiddlewareFn = async (req, res) => {
    const data = parseOrThrow(respondSchema, req.body);
    const quote = await findQuoteByToken(req.params.token);
    assertRespondable(quote, { publicToken: true });
    // Rebuilt field-by-field rather than passed as `data` directly —
    // parseOrThrow<T>'s generic return apparently widens every field to
    // optional for applyQuoteResponse's stricter parameter type (visible
    // even through an explicit `as z.infer<typeof respondSchema>` cast on
    // `data` itself), a pre-existing inference quirk that never surfaced
    // while every other caller only ever did property access on the
    // result. Safe: respondSchema.parse already guarantees these are
    // present or parseOrThrow would have thrown first.
    await applyQuoteResponse(quote, {
        action: data.action,
        name: data.name,
        email: data.email,
        declineReason: data.declineReason,
    }, { publicToken: true });

    res.status(StatusCodes.OK).json({ success: true, status: quote.status });
};
