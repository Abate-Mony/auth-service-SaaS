// @ts-ignore
import express from "express";
import { acceptRecurringSeries, claimOpenShift, createWorker, declineRecurringSeries, endWorkerBreak, getActiveJob, getJob, getMyClaims, getMyContacts, getMyEarnings, getMyJobs, getMyLocations, getMyOvertime, getMyRoute, getMyTeam, getMyTotalHours, getOpenShifts, getRecurringAssignmentGroups, getWorkerDashboardStats, manuallyAdjustAssignment, markAssignmentNoShow, requestAccountDeletion, requestMissedShiftReview, resolveAssignmentBreak, reviewAssignmentOvertime, reviewMissedShiftRequest, reviewOpenShiftClaim, saveExpoPushToken, savePushSubscription, setWorkerAutoAccept, setWorkerWeeklyHoursTarget, startWorkerBreak, toggleJobChecklistItem, updateAssignmentNote, updateAssignmentPayRate, updateWorkerJobStatus, uploadAssignmentPhoto, withdrawMissedShiftRequest, withdrawOpenShiftClaim, offerShiftGiveaway, cancelShiftGiveaway, takeShiftGiveaway } from "../controllers/workerController.js"
import { authorizePermissions }
    from "../middleware/authMiddleware.js";
import { requireNotRestricted } from "../middleware/restrictionMiddleware.js";
import upload from "../middleware/multerMiddleware.js";
const router = express.Router();
router
    .route("/").
    post(authorizePermissions("admin", "manager"), createWorker)
    .get(authorizePermissions("worker"), getMyJobs)
router.route("/:id/auto-accept").patch(authorizePermissions("admin", "manager"), setWorkerAutoAccept);
router.route("/:id/weekly-hours-target").patch(authorizePermissions("admin", "manager"), setWorkerWeeklyHoursTarget);
router.route("/me/hours").get(authorizePermissions("worker"), getMyTotalHours);
router.route("/me/earnings").get(authorizePermissions("worker"), getMyEarnings);
router.route("/me/overtime").get(authorizePermissions("worker"), getMyOvertime);
router.route("/me/contacts").get(authorizePermissions("worker"), getMyContacts);
router.route("/me/team").get(authorizePermissions("worker"), getMyTeam);
router.route("/me/locations").get(authorizePermissions("worker"), getMyLocations);
router.route("/me/route").get(authorizePermissions("worker"), getMyRoute);
router.route("/me/request-deletion").post(authorizePermissions("worker"), requestAccountDeletion);
router.route("/stats").get(authorizePermissions("worker"), getWorkerDashboardStats);
router.route("/active-job").get(authorizePermissions("worker"), getActiveJob)
// Registered before the generic "/:id" GET below — otherwise Express would
// match "/recurring-groups" (and "/open-shifts") against ":id" and call
// getJob instead.
router.route("/recurring-groups").get(authorizePermissions("worker"), getRecurringAssignmentGroups);
router.route("/recurring-jobs/:id/accept-all").patch(authorizePermissions("worker"), acceptRecurringSeries);
router.route("/recurring-jobs/:id/decline-all").patch(authorizePermissions("worker"), declineRecurringSeries);
router.route("/open-shifts").get(authorizePermissions("worker"), getOpenShifts);
router.route("/claims").get(authorizePermissions("worker"), getMyClaims);
router.route("/giveaways/:assignmentId/take")
    .post(authorizePermissions("worker"), requireNotRestricted("claim_jobs"), takeShiftGiveaway);
router.route("/open-shifts/:jobId/claim")
    .post(authorizePermissions("worker"), requireNotRestricted("claim_jobs"), claimOpenShift);
router.route("/:id/status")
.patch(updateWorkerJobStatus);
router.route("/:id/break/start").patch(authorizePermissions("worker"), startWorkerBreak);
router.route("/:id/break/end").patch(authorizePermissions("worker"), endWorkerBreak);
router.route("/:id/checklist/:itemId").patch(authorizePermissions("worker"), toggleJobChecklistItem);
router.route("/:id").get(authorizePermissions("worker"), getJob)
// Managers/admins need these too — they're the ones who actually get the
// overtime-review, auto-close and job-completed push notifications.
router.route("/push-subscription").post(authorizePermissions("worker", "admin", "manager"), savePushSubscription);
router.route("/expo-push-token").post(authorizePermissions("worker", "admin", "manager"), saveExpoPushToken);
router.route("/assignments/:assignmentId/overtime")
    .patch(authorizePermissions("admin", "manager"), reviewAssignmentOvertime);
router.route("/assignments/:assignmentId/resolve-break")
    .patch(authorizePermissions("admin", "manager"), resolveAssignmentBreak);
router.route("/assignments/:assignmentId/manual-adjustment")
    .patch(authorizePermissions("admin", "manager"), manuallyAdjustAssignment);
router.route("/assignments/:assignmentId/pay-rate")
    .patch(authorizePermissions("admin", "manager"), updateAssignmentPayRate);
router.route("/assignments/:assignmentId/missed-shift-request")
    .post(authorizePermissions("worker"), requestMissedShiftReview)
    .delete(authorizePermissions("worker"), withdrawMissedShiftRequest);
router.route("/assignments/:assignmentId/missed-shift-request/review")
    .patch(authorizePermissions("admin", "manager"), reviewMissedShiftRequest);
router.route("/assignments/:assignmentId/no-show")
    .patch(authorizePermissions("admin", "manager"), markAssignmentNoShow);
router.route("/assignments/:assignmentId/claim-review")
    .patch(authorizePermissions("admin", "manager"), reviewOpenShiftClaim);
router.route("/assignments/:assignmentId/withdraw-claim")
    .patch(authorizePermissions("worker"), withdrawOpenShiftClaim);
router.route("/assignments/:assignmentId/giveaway")
    .patch(authorizePermissions("worker"), offerShiftGiveaway)
    .delete(authorizePermissions("worker"), cancelShiftGiveaway);
router.route("/assignments/:assignmentId/note")
    .patch(authorizePermissions("worker"), updateAssignmentNote);
router.route("/assignments/:assignmentId/photos")
    .post(authorizePermissions("worker"), upload.single("photo"), uploadAssignmentPhoto);
export default router;
