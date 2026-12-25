import { Router } from "express";
import {
  getApprovalsSummary,
  getJobChangeApprovals,
  getMissedShiftApprovals,
  getOvertimeApprovals,
  getTimeOffApprovals,
} from "../controllers/approvalsController.js";
import { authorizePermissions } from "../middleware/authMiddleware.js";

// Manager Approvals page — read-only; decisions use the existing endpoints.
const router = Router();
const managers = authorizePermissions("admin", "manager");
router.get("/summary", managers, getApprovalsSummary);
router.get("/overtime", managers, getOvertimeApprovals);
router.get("/missed-shifts", managers, getMissedShiftApprovals);
router.get("/time-off", managers, getTimeOffApprovals);
router.get("/job-changes", managers, getJobChangeApprovals);
export default router;
