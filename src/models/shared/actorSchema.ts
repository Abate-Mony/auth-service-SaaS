import { Schema } from "mongoose";

// Snapshot the display name at the time of the action, even if the user later leaves.
export const ActorSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true, trim: true },
  },
  { _id: false }
);
