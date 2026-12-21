// Run after npm run build with TEST_MONGO_URI pointing to a local MongoDB.
// Each run uses a new, randomly named database.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import "express-async-errors";
import express from "express";
import mongoose from "mongoose";

const uri = process.env.TEST_MONGO_URI;
test("job recycle bin permissions, audit snapshots and assignment recovery", { skip: !uri }, async t => {
  const { default: router } = await import("../dist/routes/jobRouter.js");
  const { default: Job } = await import("../dist/models/jobModel.js");
  const { default: Assignment } = await import("../dist/models/JobAssignment.js");
  const { default: User } = await import("../dist/models/userModel.js");
  const { default: Activity } = await import("../dist/models/ActivityLog.js");
  await mongoose.connect(uri, { dbName: "bin_test_" + randomUUID().replaceAll("-", "") });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const id = () => new mongoose.Types.ObjectId();
  const company = id(), user = id(), job = id(), worker = id(), removed = id();
  await User.collection.insertOne({ _id: user, company, role: "owner", isActive: true, fullname: "Alex Smith" });
  const base = { company: String(company), date: new Date("2025-01-01"), startTime: "09:00",
    minutes: 60, status: "published", isDeleted: false, isTemplate: false, createdAt: new Date("2024-01-01") };
  const foreign = id(), legacy = id();
  await Job.collection.insertMany([
    { ...base, _id: job }, { ...base, _id: foreign, company: String(id()), isDeleted: true },
    { ...base, isTemplate: true, isDeleted: true }, { ...base, _id: legacy, isDeleted: true },
  ]);
  const assignment = { company, job, worker, isDeleted: false, status: "in-progress" };
  await Assignment.collection.insertMany([assignment, { ...assignment, worker: removed, isDeleted: true, status: "pending" }]);

  const app = express();
  app.use(express.json(), (req, res, next) => {
    req.user = { company_id: company, user_id: user, role: req.headers.role };
    next();
  }, router);
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => server.close());
  async function request(method, path, status, role = "owner") {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/" + path, {
      method, headers: { role, "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify({ deletedBy: { name: "Forged" } }),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  for (const role of ["worker", "client", "manager"]) {
    await request("GET", "deleted", 403, role);
    await request("DELETE", job, 403, role);
    await request("PATCH", job + "/restore", 403, role);
  }
  await request("PATCH", foreign + "/restore", 404);
  await request("DELETE", job, 400);
  await Assignment.updateOne({ job, worker }, { status: "accepted" });
  await request("DELETE", job, 200);
  await request("DELETE", job, 404);
  await request("GET", job, 404);
  assert.equal((await request("GET", "", 200)).totalJobs, 0);
  await User.updateOne({ _id: user }, { fullname: "New Name", role: "admin" });
  const bin = await request("GET", "deleted?limit=1", 200, "admin");
  assert.equal(bin.totalJobs, 2);
  assert.equal(bin.jobs.length, 1);
  assert.deepEqual(bin.jobs[0].deletedBy, { user: String(user), name: "Alex Smith" });
  assert.ok(bin.jobs[0].deletedAt);
  const overlap = id();
  await Job.collection.insertOne({ ...base, _id: overlap });
  await Assignment.collection.insertOne({ company, worker, job: overlap, status: "accepted", isDeleted: false });
  await request("PATCH", job + "/restore", 409);
  await Job.updateOne({ _id: overlap }, { status: "cancelled" });
  // Simulate losing the final write after assignments have been reactivated.
  const original = Job.findOneAndUpdate;
  try {
    Job.findOneAndUpdate = () => { throw new Error("simulated write failure"); };
    await request("PATCH", job + "/restore", 500);
  } finally {
    Job.findOneAndUpdate = original;
  }
  assert.equal(await Assignment.countDocuments({ job, isDeleted: false }), 0);
  assert.equal(await Job.countDocuments({ _id: job, isDeleted: true, recycleStartedAt: null }), 1);
  const restored = await request("PATCH", job + "/restore", 200, "admin");
  assert.equal(restored.job.deletedBy, null);
  assert.equal(restored.restoredAssignments, 1);
  assert.equal(await Assignment.countDocuments({ job, isDeleted: false, worker }), 1);
  assert.equal(await Assignment.countDocuments({ job, isDeleted: true, worker: removed }), 1);
  await request("PATCH", job + "/restore", 404);
  assert.deepEqual(await Activity.distinct("type", { job }), ["job_deleted", "job_restored"]);
  assert.equal((await request("PATCH", legacy + "/restore", 200)).restoredAssignments, 0);
  await User.updateOne({ _id: user }, { role: "worker" });
  await request("GET", "deleted", 403);
});
