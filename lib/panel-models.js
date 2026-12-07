// Demo host project: data models (in a real SaaS these would be Mongoose / Prisma / Sequelize models).
// The copilot never imports this file; it discovers it by scanning the source.

export const defineModel = (name, fields) => ({ name, fields });

export const InvoiceStatus = Object.freeze({ UNPAID: "unpaid", PAID: "paid", OVERDUE: "overdue", CANCELLED: "cancelled" });
export const CampaignStatus = Object.freeze({ ACTIVE: "active", PAUSED: "paused", ENDED: "ended" });

export const Advertiser = defineModel("Advertiser", {
  id: { type: Number, readOnly: true },
  name: { type: String, required: true, description: "Company name" },
  email: { type: String },
  createdAt: { type: Date, readOnly: true },
});

export const Publisher = defineModel("Publisher", {
  id: { type: Number, readOnly: true },
  name: { type: String, required: true },
  email: { type: String },
  website: { type: String },
  status: { type: String, enum: ["pending", "approved", "blocked"], default: "pending" },
  createdAt: { type: Date, readOnly: true },
});

export const Campaign = defineModel("Campaign", {
  id: { type: Number, readOnly: true },
  name: { type: String, required: true },
  advertiserId: { type: Number, ref: "Advertiser", required: true },
  publisherIds: { type: [Number], ref: "Publisher", default: [] },
  payout: { type: Number, min: 0, default: 0, description: "Payout per conversion in INR" },
  status: { type: String, enum: Object.values(CampaignStatus), default: CampaignStatus.ACTIVE },
  createdAt: { type: Date, readOnly: true },
});

export const Invoice = defineModel("Invoice", {
  id: { type: Number, readOnly: true },
  number: { type: String, readOnly: true, description: "Invoice number, e.g. INV-1023" },
  advertiserId: { type: Number, ref: "Advertiser", required: true },
  amount: { type: Number, required: true, min: 0.01, description: "Amount in INR" },
  month: { type: String, description: "Billing month, e.g. 2026-12" },
  status: { type: String, enum: Object.values(InvoiceStatus), default: InvoiceStatus.UNPAID },
  paidAt: { type: Date, readOnly: true },
  createdAt: { type: Date, readOnly: true },
});

export const MODELS = { advertisers: Advertiser, publishers: Publisher, campaigns: Campaign, invoices: Invoice };
