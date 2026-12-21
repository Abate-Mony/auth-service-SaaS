import { StatusCodes } from "http-status-codes";
import { MiddlewareFn } from "../interfaces/expresstype.js";
import ActivityLog from "../models/ActivityLog.js";
import Job from "../models/jobModel.js";
import { NotFoundError } from "../errors/customErrors.js";

export const getJobTimeline: MiddlewareFn = async (req, res) => {
    const { id: jobId } = req.params;
    const job = await Job.exists({ _id: jobId, company: String(req.user.company_id), isDeleted: false });
    if (!job) throw new NotFoundError("Job not found");

    const activity = await ActivityLog.find({ job: jobId })
        .sort({ createdAt: 1 }) // oldest first, matching your example (top = earliest)
        .populate("actor", "fullname")
        .populate("workers", "fullname");

    res.status(StatusCodes.OK).json({ activity });
};