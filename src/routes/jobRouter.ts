// @ts-ignore
import { Router } from "express";
import {
  createJob,
  deleteJobAttachment,
  duplicateJob,
  exportJobs,
  getAllJobs,
  getJob,
  updateJob,
  uploadJobAttachment,
} from "../controllers/jobController.js";
import { deleteJob, getDeletedJobs, restoreJob, permanentlyDeleteJob } from "../controllers/jobRecycleBinController.js";
import { getPastJobsFor } from "../controllers/pastJobsController.js";
import { authorizePermissions } from "../middleware/authMiddleware.js";
import upload from "../middleware/multerMiddleware.js";

const router = Router();

router.route("/")
  .get(getAllJobs)
  .post(createJob);
 router.route("/export").get(authorizePermissions("admin", "manager"), exportJobs);
// New Job form: "You've done a job here before" — must come before "/:id"
router.get("/past-for", authorizePermissions("admin", "manager"), getPastJobsFor);
 router.route("/duplicate-job/:id").
 post(authorizePermissions("admin","manager"),duplicateJob)
// The admin guard also permits company owners.
router.get("/deleted", authorizePermissions("admin"), getDeletedJobs);
router.patch("/:id/restore", authorizePermissions("admin"), restoreJob);
router.delete("/:id/permanent", authorizePermissions("admin"), permanentlyDeleteJob);
router.route("/:id")
  .get(getJob)
  .patch(updateJob)
  .delete(authorizePermissions("admin"), deleteJob);

router.route("/:id/attachment")
  .post(authorizePermissions("admin", "manager"), upload.single("attachment"), uploadJobAttachment)
  .delete(authorizePermissions("admin", "manager"), deleteJobAttachment);


export default router;