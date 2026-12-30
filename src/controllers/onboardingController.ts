import { StatusCodes } from "http-status-codes";
import { MiddlewareFn } from "../interfaces/expresstype.js";
import Company from "../models/company.js";
import Client from "../models/clientModel.js";
import User from "../models/userModel.js";
import Invitation from "../models/invitationModel.js";
import Job from "../models/jobModel.js";
import JobAssignment from "../models/JobAssignment.js";
import Invoice from "../models/invoiceModel.js";
import { buildOnboardingChecklist } from "../utils/onboardingChecklist.js";

// GET /companies/onboarding — the dashboard's getting-started checklist.
export const getOnboardingChecklist: MiddlewareFn = async (req, res) => {
    const company = req.user.company_id;
    const companyStr = String(company);

    const [settings, client, worker, invitedWorker, job, clockIn, invoice] = await Promise.all([
        Company.findById(company).select("onboardingChecklistHiddenAt").lean(),
        Client.exists({ company, isDeleted: { $ne: true } }),
        User.exists({ company, role: "worker" }),
        Invitation.exists({ company, role: "worker" }),
        Job.exists({ company: companyStr, isDeleted: { $ne: true }, isTemplate: { $ne: true } }),
        JobAssignment.exists({ company, checkedInAt: { $ne: null } }),
        Invoice.exists({ company, status: { $ne: "draft" } }),
    ]);

    const checklist = buildOnboardingChecklist(
        {
            client: !!client,
            // Sending the invite counts: the worker joining is up to them.
            worker: !!worker || !!invitedWorker,
            job: !!job,
            clockIn: !!clockIn,
            invoice: !!invoice,
        },
        settings?.onboardingChecklistHiddenAt,
    );

    res.status(StatusCodes.OK).json({ success: true, ...checklist });
};

// PATCH /companies/onboarding/hide — hide the checklist for the company.
export const hideOnboardingChecklist: MiddlewareFn = async (req, res) => {
    await Company.updateOne({ _id: req.user.company_id }, { $set: { onboardingChecklistHiddenAt: new Date() } });
    res.status(StatusCodes.OK).json({ success: true });
};
