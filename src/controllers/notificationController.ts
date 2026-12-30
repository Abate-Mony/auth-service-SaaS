import { StatusCodes } from "http-status-codes";
import { NotFoundError } from "../errors/customErrors.js";
import { MiddlewareFn } from "../interfaces/expresstype.js";
import Notification from "../models/Notification.js";
import mongoose from "mongoose";
import { categoryTypeFilter, notificationCategory } from "../utils/notificationCategory.js";

const positiveInteger = (value: unknown, fallback: number, maximum: number): number => {
  const parsed = typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
};

// The manager/admin's personal notification inbox — every entry here was
// already delivered as a push (or would have been, had they subscribed);
// this is just the durable record of it. See utils/notifyUser.ts for where
// these get written.
export const getMyNotifications: MiddlewareFn = async (req, res) => {
  const userId = req.user.user_id;
  const scope = { user: userId, company: req.user.company_id };
  // ?category=action|update narrows the list (the bell panel's tabs); the
  // counts below always cover everything.
  const listScope = { ...scope, ...categoryTypeFilter(req.query.category) };
  const page = positiveInteger(req.query.page, 1, 1_000_000);
  const limit = positiveInteger(req.query.limit, 20, 50);

  const [notifications, total, unreadCount, actionUnreadCount] = await Promise.all([
    Notification.find(listScope)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Notification.countDocuments(listScope),
    // Unread across everything, not just this page — a badge that reset to
    // "0 unread" once you'd paged past the first 20 would be worse than
    // useless, so this is a real count, not derived from `notifications`.
    Notification.countDocuments({ ...scope, isRead: false }),
    // What the web bell's badge shows: only things waiting on the reader.
    Notification.countDocuments({ ...scope, isRead: false, ...categoryTypeFilter("action") }),
  ]);

  res.status(StatusCodes.OK).json({
    success: true,
    notifications: notifications.map(n => ({ ...n, category: notificationCategory(n.type) })),
    page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    total,
    unreadCount,
    actionUnreadCount,
  });
};

export const markNotificationRead: MiddlewareFn = async (req, res) => {
  const userId = req.user.user_id;
  const { id } = req.params;
  if (typeof id !== "string" || !mongoose.isValidObjectId(id)) throw new NotFoundError("Notification not found.");

  const notification = await Notification.findOneAndUpdate(
    { _id: id, user: userId, company: req.user.company_id },
    { isRead: true },
    { new: true }
  );
  if (!notification) throw new NotFoundError("Notification not found.");

  res.status(StatusCodes.OK).json({ success: true, notification });
};

export const markAllNotificationsRead: MiddlewareFn = async (req, res) => {
  const userId = req.user.user_id;

  await Notification.updateMany({ user: userId, company: req.user.company_id, isRead: false }, { isRead: true });

  res.status(StatusCodes.OK).json({ success: true });
};
