export interface StoreConfig {
  storeName: string;
  storeLocationGstin: string;
  defaultMarginPercent: number;
  gstRatePercent: number;
  quoteValidityDays: number;
  onDemandAdvancePercent: number;
}

export interface RawInventoryRecord {
  item_id: string;
  category: string;
  model_name: string;
  specs: string;
  buy_price: number;
  margin_percent: number | null;
  stock_status: string;
}

export interface PublicInventoryItem {
  item_id: string;
  category: string;
  model_name: string;
  specs: string;
  selling_price: number;
  stock_status: string;
}

export interface AdminInventoryItem {
  item_id: string;
  category: string;
  model_name: string;
  specs: string;
  buy_price: number;
  margin_percent: number | null;
  effective_margin_percent: number;
  selling_price: number;
  stock_status: string;
}

export interface TaxLineItem {
  item_id: string;
  category: string;
  model_name: string;
  specs: string;
  stock_status: string;
  quantity: number;
  unit_selling_price_excl_gst: number;
  line_total_excl_gst: number;
}

export interface TaxCalculationResult {
  status: "ok" | "no_dataset" | "invalid_items" | "error";
  message?: string;
  currency?: "INR";
  items?: TaxLineItem[];
  subtotal_excl_gst?: number;
  extra_discount_percent?: number;
  discount_amount?: number;
  taxable_amount_excl_gst?: number;
  gst_rate_percent?: number;
  gst_amount?: number;
  grand_total_incl_gst?: number;
}

export interface SearchDatasetResult {
  status: "ok" | "no_dataset";
  message?: string;
  price_basis?: string;
  gst_rate_percent?: number;
  count: number;
  items: PublicInventoryItem[];
}

export type QuoteStatus =
  | "Pending Approval"
  | "Approved"
  | "Paid"
  | "Rejected";

export interface QuotationDocumentData {
  quoteId: string;
  issuedAt: string;
  validUntil: string;
  validityDays: number;
  storeName: string;
  storeLocationGstin: string;
  customerName: string;
  customerPhone: string;
  items: TaxLineItem[];
  subtotalExclGst: number;
  extraDiscountPercent: number;
  discountAmount: number;
  taxableAmountExclGst: number;
  gstRatePercent: number;
  gstAmount: number;
  grandTotalInclGst: number;
  advancePercent: number;
  advanceAmount: number;
  hasOnDemand: boolean;
  status: QuoteStatus;
  approvedAt: string | null;
  paymentMethod: string | null;
  paymentRef: string | null;
  paidAt: string | null;
}

export interface PublicStoreStatus {
  storeName: string;
  storeLocationGstin: string;
  gstRatePercent: number;
  quoteValidityDays: number;
  onDemandAdvancePercent: number;
  hasDataset: boolean;
  itemCount: number;
  catalogItems: PublicInventoryItem[];
  latestQuote: QuotationDocumentData | null;
}

export interface QuoteLogRow {
  quote_id: string;
  timestamp: string;
  customer_name: string;
  customer_phone: string;
  items: string;
  subtotal_before_gst: string;
  discount_percent: string;
  gst_rate_percent: string;
  gst_amount: string;
  grand_total: string;
  advance_percent: string;
  advance_amount: string;
  valid_until: string;
  status: string;
  approved_at: string;
  payment_ref: string;
  paid_at: string;
  quote_file: string;
}

export interface ChatTurnMessage {
  role: "user" | "assistant";
  content: string;
  options?: PublicInventoryItem[];
  followUpActions?: string[];
}
