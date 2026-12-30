import mongoose, { Schema } from "mongoose";

/**
 * One emailed code that confirms a Cash on Delivery order. The code itself is NEVER stored: only a keyed hash.
 * Rows disappear on their own after a day (TTL index).
 */
const CodOtpSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    email: { type: String, required: true },
    phone: { type: String, required: true },
    codeHash: { type: String, required: true },
    ip: { type: String, default: "" },
    tries: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
    /** Set when the right code was entered. */
    verifiedAt: { type: Date, default: null },
    /** Set when the order that used it was created (a code works for ONE order). */
    consumedAt: { type: Date, default: null },
    /** Set when a newer code replaced this one. */
    supersededAt: { type: Date, default: null },
  },
  { timestamps: true }
);
CodOtpSchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 });
CodOtpSchema.index({ phone: 1, createdAt: -1 });
CodOtpSchema.index({ ip: 1, createdAt: -1 });

export const CodOtp = mongoose.models.CodOtp || mongoose.model("CodOtp", CodOtpSchema);
