/**
 * Order model — Mongoose schema.
 *
 * Represents a placed order: items, pricing, Razorpay IDs,
 * delivery address, status history, and tracking info.
 */

import mongoose, { Schema, model, models, Document } from "mongoose";

// ── Sub-schemas ───────────────────────────────────────────────────────────────

interface OrderItem {
  productId: string;
  sku: string;
  title: string;
  image: string;
  size: string;
  color: string;
  pricePaise: number;
  quantity: number;
}

interface DeliveryAddress {
  name: string;
  email?: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  pincode: string;
  phone: string;
}

interface StatusEvent {
  status: string;
  note?: string;
  at: Date;
  /** Who made the change: the customer, an admin, or the system (payments). */
  by?: "customer" | "admin" | "system";
  /** INTERNAL: which admin account did it. Never shown to the customer. */
  actor?: string;
}

/** The return pickup (reverse shipment) for a customer's return request. Created only after an admin approves; shipping it spends wallet money. */
export type ReturnState = "none" | "creating" | "created" | "shipping" | "shipped" | "review" | "failed";
export interface ShipmaxxReturnInfo {
  state: ReturnState;
  /** ShipMaxx's own return order id (separate from the original order id). */
  returnOrderId?: number;
  awb?: string;
  courier?: string;
  note?: string;
  approvedBy?: string;
  claimedAt?: Date | null;
  updatedAt?: Date;
  trackingStatus?: string;
  trackingCheckedAt?: Date | null;
}

/** Where this order is with ShipMaxx. "review" = a person must look (never retried automatically). */
export type ShipmaxxState = "not_sent" | "creating" | "created" | "review" | "failed" | "cancelled";
export interface ShipmaxxInfo {
  state: ShipmaxxState;
  /** ShipMaxx's own numeric order id (kept separate from our order number). */
  orderId?: number;
  /** The order_number we sent, so it can be searched in ShipMaxx. */
  orderNumber?: string;
  /** Total ShipMaxx reports for the order, checked against ours before anything ships. */
  verifiedAt?: Date | null;
  claimedAt?: Date | null;
  attempts?: number;
  /** Short, masked reason when state is review/failed. */
  note?: string;
  updatedAt?: Date;
  /** The shipping label (AWB) step. Created only when an admin approves; spends wallet money. */
  awbState?: AwbState;
  awb?: string;
  awbCourier?: string;
  /** Link to the printable label. Contains the customer's address: ADMIN ONLY, never sent to the customer. */
  labelUrl?: string;
  awbCreatedAt?: Date | null;
  awbClaimedAt?: Date | null;
  awbNote?: string;
  awbApprovedBy?: string;
  /** Set when the shipping number was cancelled at ShipMaxx (ShipMaxx then refunds the shipping charge to OUR wallet; the customer's refund is separate). */
  awbCancelledAt?: Date | null;
  awbCancelReason?: string;
  /** The courier's latest words, copied here by the tracking job (what customers see). */
  tracking?: { status: string; location?: string; at?: Date | null; events?: { status: string; location?: string; at?: Date | null }[] };
  trackingCheckedAt?: Date | null;
}
export type AwbState = "none" | "creating" | "created" | "cancelling" | "cancelled" | "review" | "failed";

export interface IOrder extends Document {
  userId: string;
  items: OrderItem[];
  subtotalPaise: number;
  discountPaise: number;
  shippingPaise: number;
  codFeePaise: number;
  totalPaise: number;
  couponCode?: string;
  deliveryAddress: DeliveryAddress;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  paymentMethod: "razorpay" | "cod";
  paymentStatus: "pending" | "paid" | "failed" | "refund_pending" | "refunded";
  fulfillmentStatus: "processing" | "confirmed" | "packed" | "on_hold" | "shipped" | "out_for_delivery" | "delivery_failed" | "delivered" | "cancelled" | "rto" | "return_requested" | "returned";
  deliveredAt?: Date | null;
  cancelledAt?: Date | null;
  cancelReason?: string;
  /** Private notes for the team - never shown to the customer. */
  adminNotes?: { text: string; at: Date }[];
  /** Set when a customer asks to cancel an order that has already shipped; the admin approves or ignores it. */
  cancelRequestedAt?: Date | null;
  cancelRequestReason?: string;
  returnReason?: string;
  returnRequestedAt?: Date | null;
  trackingNumber?: string;
  trackingUrl?: string;
  courierName?: string;
  statusHistory: StatusEvent[];
  notes?: string;
  /** Set once the "order placed" emails have been sent (prevents duplicates). */
  emailNotifiedAt?: Date | null;
  /** Per-size stock was reserved for this order, and when it was given back (cancel / return / RTO). */
  stockReserved?: boolean;
  stockReleasedAt?: Date | null;
  /** Client-generated key so a double-click / retry can't create two orders. */
  idempotencyKey?: string;
  /** Meta tracking: what the shopper agreed to and the browser ids captured when the order was placed. */
  tracking?: { consent: boolean; fbp?: string; fbc?: string; ip?: string; userAgent?: string; sourceUrl?: string };
  /** Set (atomically) when the Purchase was sent to Meta, so it is sent once per order. */
  metaPurchaseSentAt?: Date | null;
  /** COD only: when the customer confirmed with the emailed code (an order is never created without it). */
  codVerifiedAt?: Date | null;
  /** The ShipMaxx side of this order (lib/shipmaxx/order-sync.ts). */
  shipmaxx?: ShipmaxxInfo;
  /** The return pickup for a return request (lib/shipmaxx/return-flow.ts). */
  shipmaxxReturn?: ShipmaxxReturnInfo;
  /** How delivery was priced when the order was placed (lib/delivery-quote.ts): what was charged, the rate card, and ShipMaxx's own quote. */
  shippingQuote?: {
    charged: "rate-card" | "shipmaxx";
    chargedPaise: number;
    rateCardPaise: number;
    shipmaxxRatePaise?: number;
    courierName?: string;
    carrierId?: number;
    etaDays?: number;
    fallbackReason?: string;
    quotedAt: Date;
  };
  createdAt: Date;
  updatedAt: Date;
}

const OrderItemSchema = new Schema<OrderItem>({
  productId: { type: String, required: true },
  sku: { type: String, required: true },
  title: { type: String, required: true },
  image: { type: String, required: true },
  size: { type: String, required: true },
  color: { type: String, default: "" },
  pricePaise: { type: Number, required: true, min: 0 },
  quantity: { type: Number, required: true, min: 1 },
}, { _id: false });

const AddressSchema = new Schema<DeliveryAddress>({
  name: { type: String, required: true },
  email: { type: String },
  line1: { type: String, required: true },
  line2: { type: String },
  city: { type: String, required: true },
  state: { type: String, required: true },
  pincode: { type: String, required: true, match: /^\d{6}$/ },
  phone: { type: String, required: true, match: /^\d{10}$/ },
}, { _id: false });

const StatusEventSchema = new Schema<StatusEvent>({
  status: { type: String, required: true },
  note: { type: String },
  at: { type: Date, default: Date.now },
  by: { type: String, enum: ["customer", "admin", "system"] },
  actor: { type: String, maxlength: 60 },
}, { _id: false });

const OrderSchema = new Schema<IOrder>(
  {
    userId: { type: String, required: true, index: true },
    items: { type: [OrderItemSchema], required: true, validate: [(v: OrderItem[]) => v.length > 0, "Order must have at least one item"] },
    subtotalPaise: { type: Number, required: true, min: 0 },
    discountPaise: { type: Number, default: 0, min: 0 },
    shippingPaise: { type: Number, default: 0, min: 0 },
    codFeePaise: { type: Number, default: 0, min: 0 },
    totalPaise: { type: Number, required: true, min: 0 },
    couponCode: { type: String },
    deliveryAddress: { type: AddressSchema, required: true },
    razorpayOrderId: { type: String, unique: true, sparse: true },
    razorpayPaymentId: { type: String },
    paymentMethod: { type: String, enum: ["razorpay", "cod"], default: "razorpay" },
    paymentStatus: {
      type: String,
      enum: ["pending", "paid", "failed", "refund_pending", "refunded"],
      default: "pending",
    },
    fulfillmentStatus: {
      type: String,
      enum: ["processing", "confirmed", "packed", "on_hold", "shipped", "out_for_delivery", "delivery_failed", "delivered", "cancelled", "rto", "return_requested", "returned"],
      default: "processing",
    },
    trackingNumber: { type: String },
    trackingUrl: { type: String },
    courierName: { type: String },
    statusHistory: { type: [StatusEventSchema], default: [] },
    notes: { type: String, maxlength: 500 },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, maxlength: 300 },
    adminNotes: { type: [new Schema({ text: { type: String, maxlength: 500, required: true }, at: { type: Date, default: Date.now } }, { _id: false })], default: [] },
    cancelRequestedAt: { type: Date, default: null },
    cancelRequestReason: { type: String, maxlength: 300 },
    returnReason: { type: String, maxlength: 300 },
    returnRequestedAt: { type: Date, default: null },
    emailNotifiedAt: { type: Date, default: null },
    stockReserved: { type: Boolean, default: false },
    stockReleasedAt: { type: Date, default: null },
    idempotencyKey: { type: String, maxlength: 80 },
    tracking: {
      type: new Schema({
        consent: { type: Boolean, default: false },
        fbp: { type: String, maxlength: 100 },
        fbc: { type: String, maxlength: 400 },
        ip: { type: String, maxlength: 64 },
        userAgent: { type: String, maxlength: 500 },
        sourceUrl: { type: String, maxlength: 500 },
      }, { _id: false }),
      default: undefined,
    },
    metaPurchaseSentAt: { type: Date, default: null },
    codVerifiedAt: { type: Date, default: null },
    shipmaxx: {
      type: new Schema({
        state: { type: String, enum: ["not_sent", "creating", "created", "review", "failed", "cancelled"], default: "not_sent" },
        orderId: { type: Number },
        orderNumber: { type: String, maxlength: 60 },
        verifiedAt: { type: Date, default: null },
        claimedAt: { type: Date, default: null },
        attempts: { type: Number, default: 0 },
        note: { type: String, maxlength: 300 },
        updatedAt: { type: Date },
        awbState: { type: String, enum: ["none", "creating", "created", "cancelling", "cancelled", "review", "failed"] },
        awb: { type: String, maxlength: 60 },
        awbCourier: { type: String, maxlength: 80 },
        labelUrl: { type: String, maxlength: 500 },
        awbCreatedAt: { type: Date, default: null },
        awbClaimedAt: { type: Date, default: null },
        awbNote: { type: String, maxlength: 300 },
        awbApprovedBy: { type: String, maxlength: 60 },
        awbCancelledAt: { type: Date, default: null },
        awbCancelReason: { type: String, maxlength: 300 },
        trackingCheckedAt: { type: Date, default: null },
        tracking: {
          type: new Schema({
            status: { type: String, maxlength: 200 },
            location: { type: String, maxlength: 200 },
            at: { type: Date, default: null },
            events: { type: [new Schema({ status: { type: String, maxlength: 200 }, location: { type: String, maxlength: 200 }, at: { type: Date, default: null } }, { _id: false })], default: [] },
          }, { _id: false }),
          default: undefined,
        },
      }, { _id: false }),
      default: undefined,
    },
    shipmaxxReturn: {
      type: new Schema({
        state: { type: String, enum: ["none", "creating", "created", "shipping", "shipped", "review", "failed"], default: "none" },
        returnOrderId: { type: Number },
        awb: { type: String, maxlength: 60 },
        courier: { type: String, maxlength: 80 },
        note: { type: String, maxlength: 300 },
        approvedBy: { type: String, maxlength: 60 },
        claimedAt: { type: Date, default: null },
        updatedAt: { type: Date },
        trackingStatus: { type: String, maxlength: 200 },
        trackingCheckedAt: { type: Date, default: null },
      }, { _id: false }),
      default: undefined,
    },
    shippingQuote: {
      type: new Schema({
        charged: { type: String, enum: ["rate-card", "shipmaxx"], required: true },
        chargedPaise: { type: Number, required: true, min: 0 },
        rateCardPaise: { type: Number, required: true, min: 0 },
        shipmaxxRatePaise: { type: Number, min: 0 },
        courierName: { type: String, maxlength: 80 },
        carrierId: { type: Number },
        etaDays: { type: Number },
        fallbackReason: { type: String, maxlength: 40 },
        quotedAt: { type: Date, required: true },
      }, { _id: false }),
      default: undefined,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
  }
);

// ── Indexes ──────────────────────────────────────────────────────────────────
OrderSchema.index({ userId: 1, createdAt: -1 });
// razorpayOrderId is already indexed (unique + sparse) on the field; a second non-sparse unique index would
// make every COD order (no Razorpay id) collide on null.
OrderSchema.index({ razorpayPaymentId: 1 }, { sparse: true });
OrderSchema.index({ paymentStatus: 1, fulfillmentStatus: 1 });
// COD limits look orders up by phone number.
OrderSchema.index({ "deliveryAddress.phone": 1, paymentMethod: 1, createdAt: -1 });
// One order per (customer, checkout attempt); partial so orders without a key are unaffected.
OrderSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });

// ── Virtual: order number (human-readable) ────────────────────────────────────
OrderSchema.virtual("orderNumber").get(function (this: IOrder) {
  const id = (this._id as mongoose.Types.ObjectId).toString();
  return `CR-${id.slice(-6).toUpperCase()}`;
});

export const Order = models.Order || model<IOrder>("Order", OrderSchema);
