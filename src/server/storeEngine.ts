import type {
  AdminInventoryItem,
  PublicInventoryItem,
  QuoteLogRow,
  RawInventoryRecord,
  SearchDatasetResult,
  StoreConfig,
  TaxCalculationResult,
  TaxLineItem,
} from "../shared/types.ts";

export const REQUIRED_INVENTORY_COLUMNS = [
  "item_id",
  "category",
  "model_name",
  "specs",
  "buy_price",
  "margin_percent",
  "stock_status",
] as const;

export const QUOTES_LOG_COLUMNS = [
  "quote_id",
  "timestamp",
  "customer_name",
  "customer_phone",
  "items",
  "subtotal_before_gst",
  "discount_percent",
  "gst_rate_percent",
  "gst_amount",
  "grand_total",
  "advance_percent",
  "advance_amount",
  "valid_until",
  "quote_file",
] as const;

export function createDefaultStoreConfig(): StoreConfig {
  return {
    storeName: "",
    storeLocationGstin: "",
    defaultMarginPercent: 10,
    gstRatePercent: 18,
    quoteValidityDays: 3,
    onDemandAdvancePercent: 20,
  };
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function formatInr(amount: number): string {
  return `₹${amount.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function computeEffectiveMargin(
  rawMargin: number | null | undefined,
  defaultMarginPercent: number
): number {
  if (
    typeof rawMargin === "number" &&
    Number.isFinite(rawMargin) &&
    rawMargin >= 0
  ) {
    return rawMargin;
  }
  return Math.max(0, Number.isFinite(defaultMarginPercent) ? defaultMarginPercent : 0);
}

export function calculateSellingPrice(
  buyPrice: number,
  effectiveMarginPercent: number
): number {
  return round2(buyPrice * (1 + effectiveMarginPercent / 100));
}

export function parseRawInventoryRows(
  rawRows: Record<string, unknown>[]
): { records: RawInventoryRecord[]; error?: string } {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return { records: [], error: "Uploaded dataset has no data rows." };
  }

  const firstKeys = new Set(
    Object.keys(rawRows[0]).map((k) => k.trim().toLowerCase())
  );
  const missingCols = REQUIRED_INVENTORY_COLUMNS.filter(
    (col) => !firstKeys.has(col)
  );
  if (missingCols.length > 0) {
    return {
      records: [],
      error: `Missing required column(s): ${missingCols.join(", ")}`,
    };
  }

  const records: RawInventoryRecord[] = [];
  for (const raw of rawRows) {
    const normalized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      normalized[k.trim().toLowerCase()] = v;
    }

    const itemId = String(normalized["item_id"] ?? "").trim();
    const buyPriceNum = Number(normalized["buy_price"]);
    if (!itemId || !Number.isFinite(buyPriceNum) || buyPriceNum < 0) {
      continue;
    }

    const rawMarginVal = normalized["margin_percent"];
    let marginPercent: number | null = null;
    if (
      rawMarginVal !== undefined &&
      rawMarginVal !== null &&
      String(rawMarginVal).trim() !== ""
    ) {
      const parsedMargin = Number(rawMarginVal);
      if (Number.isFinite(parsedMargin) && parsedMargin >= 0) {
        marginPercent = parsedMargin;
      }
    }

    records.push({
      item_id: itemId,
      category: String(normalized["category"] ?? "").trim(),
      model_name: String(normalized["model_name"] ?? "").trim(),
      specs: String(normalized["specs"] ?? "").trim(),
      buy_price: buyPriceNum,
      margin_percent: marginPercent,
      stock_status: String(normalized["stock_status"] ?? "").trim(),
    });
  }

  if (records.length === 0) {
    return {
      records: [],
      error:
        "No valid rows found. Ensure item_id is non-empty and buy_price is a valid non-negative number.",
    };
  }

  return { records };
}

export function toPublicInventoryItem(
  record: RawInventoryRecord,
  defaultMarginPercent: number
): PublicInventoryItem {
  const effectiveMargin = computeEffectiveMargin(
    record.margin_percent,
    defaultMarginPercent
  );
  return {
    item_id: record.item_id,
    category: record.category,
    model_name: record.model_name,
    specs: record.specs,
    selling_price: calculateSellingPrice(record.buy_price, effectiveMargin),
    stock_status: record.stock_status,
  };
}

export function toAdminInventoryItems(
  records: RawInventoryRecord[],
  defaultMarginPercent: number
): AdminInventoryItem[] {
  return records.map((record) => {
    const effectiveMargin = computeEffectiveMargin(
      record.margin_percent,
      defaultMarginPercent
    );
    return {
      item_id: record.item_id,
      category: record.category,
      model_name: record.model_name,
      specs: record.specs,
      buy_price: record.buy_price,
      margin_percent: record.margin_percent,
      effective_margin_percent: effectiveMargin,
      selling_price: calculateSellingPrice(record.buy_price, effectiveMargin),
      stock_status: record.stock_status,
    };
  });
}

export function searchDataset(
  records: RawInventoryRecord[],
  config: StoreConfig,
  params: { category?: string | null; max_budget?: number | null; keyword?: string | null }
): SearchDatasetResult {
  if (!records || records.length === 0) {
    return {
      status: "no_dataset",
      message:
        "No inventory dataset is currently uploaded. Politely ask the customer to check back shortly while the store updates its catalog.",
      count: 0,
      items: [],
    };
  }

  let items = records.map((r) =>
    toPublicInventoryItem(r, config.defaultMarginPercent)
  );

  if (params.category && params.category.trim()) {
    const catQ = params.category.trim().toLowerCase();
    items = items.filter((it) => it.category.toLowerCase().includes(catQ));
  }

  if (params.keyword && params.keyword.trim()) {
    const tokens = params.keyword
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    items = items.filter((it) => {
      const haystack =
        `${it.item_id} ${it.category} ${it.model_name} ${it.specs}`.toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }

  if (
    params.max_budget !== undefined &&
    params.max_budget !== null &&
    Number.isFinite(Number(params.max_budget))
  ) {
    const budget = Number(params.max_budget);
    items = items.filter((it) => it.selling_price <= budget);
  }

  items.sort((a, b) => a.selling_price - b.selling_price);

  return {
    status: "ok",
    price_basis: "selling_price is BEFORE GST",
    gst_rate_percent: config.gstRatePercent,
    count: items.length,
    items: items.slice(0, 25),
  };
}

export function calculatePriceWithTax(
  records: RawInventoryRecord[],
  config: StoreConfig,
  params: { item_ids: string[]; extra_discount_percent?: number }
): TaxCalculationResult {
  if (!records || records.length === 0) {
    return {
      status: "no_dataset",
      message: "No inventory dataset is currently uploaded.",
    };
  }

  if (!Array.isArray(params.item_ids) || params.item_ids.length === 0) {
    return {
      status: "error",
      message: "At least one item_id must be provided.",
    };
  }

  const catalogMap = new Map<string, PublicInventoryItem>();
  for (const r of records) {
    const pub = toPublicInventoryItem(r, config.defaultMarginPercent);
    catalogMap.set(pub.item_id.toUpperCase(), pub);
  }

  const counts = new Map<string, number>();
  const missingIds: string[] = [];

  for (const rawId of params.item_ids) {
    const norm = String(rawId ?? "").trim().toUpperCase();
    if (!norm) continue;
    if (!catalogMap.has(norm)) {
      missingIds.push(String(rawId).trim());
    } else {
      counts.set(norm, (counts.get(norm) ?? 0) + 1);
    }
  }

  if (missingIds.length > 0) {
    return {
      status: "invalid_items",
      message: `These item_id(s) were not found in the uploaded catalog: ${missingIds.join(", ")}`,
    };
  }

  if (counts.size === 0) {
    return {
      status: "error",
      message: "No valid item_ids supplied.",
    };
  }

  const items: TaxLineItem[] = [];
  let subtotalBeforeDiscount = 0;

  for (const [normId, qty] of counts.entries()) {
    const it = catalogMap.get(normId)!;
    const lineTotal = round2(it.selling_price * qty);
    subtotalBeforeDiscount += lineTotal;
    items.push({
      item_id: it.item_id,
      category: it.category,
      model_name: it.model_name,
      specs: it.specs,
      stock_status: it.stock_status,
      quantity: qty,
      unit_selling_price_excl_gst: it.selling_price,
      line_total_excl_gst: lineTotal,
    });
  }

  subtotalBeforeDiscount = round2(subtotalBeforeDiscount);
  const rawDiscount = Number(params.extra_discount_percent ?? 0);
  const discountPct = Math.min(
    100,
    Math.max(0, Number.isFinite(rawDiscount) ? rawDiscount : 0)
  );
  const discountAmount = round2(subtotalBeforeDiscount * (discountPct / 100));
  const taxableAmount = round2(subtotalBeforeDiscount - discountAmount);
  const gstRate = Math.max(0, config.gstRatePercent);
  const gstAmount = round2(taxableAmount * (gstRate / 100));
  const grandTotal = round2(taxableAmount + gstAmount);

  return {
    status: "ok",
    currency: "INR",
    items,
    subtotal_excl_gst: subtotalBeforeDiscount,
    extra_discount_percent: discountPct,
    discount_amount: discountAmount,
    taxable_amount_excl_gst: taxableAmount,
    gst_rate_percent: gstRate,
    gst_amount: gstAmount,
    grand_total_incl_gst: grandTotal,
  };
}

export function buildQuotationMarkdown(params: {
  quoteId: string;
  issuedAtLabel: string;
  validUntil: string;
  customerName: string;
  customerPhone: string;
  config: StoreConfig;
  calc: TaxCalculationResult;
}): string {
  const {
    quoteId,
    issuedAtLabel,
    validUntil,
    customerName,
    customerPhone,
    config,
    calc,
  } = params;

  const items = calc.items ?? [];
  const grandTotal = calc.grand_total_incl_gst ?? 0;
  const advancePct = config.onDemandAdvancePercent;
  const advanceAmount = round2(grandTotal * (advancePct / 100));

  let hasOnDemand = false;
  const itemRows = items.map((it, idx) => {
    const statusLower = it.stock_status.toLowerCase();
    if (
      !statusLower.includes("in stock") &&
      (statusLower.includes("out") ||
        statusLower.includes("demand") ||
        statusLower.includes("order") ||
        !statusLower.includes("stock"))
    ) {
      hasOnDemand = true;
    }
    return `| ${idx + 1} | \`${it.item_id}\` | ${it.model_name} | ${it.specs} | ${it.stock_status} | ${it.quantity} | ${formatInr(it.unit_selling_price_excl_gst)} | ${formatInr(it.line_total_excl_gst)} |`;
  });

  const advanceNote = hasOnDemand
    ? `- **On-Demand / Special Order Advance (${advancePct.toFixed(0)}%):** ${formatInr(advanceAmount)} required to confirm procurement.`
    : `- **Standard On-Demand Advance Policy (${advancePct.toFixed(0)}%):** ${formatInr(advanceAmount)} applicable if any item requires special ordering.`;

  const discountRow =
    (calc.discount_amount ?? 0) > 0
      ? `| Extra Discount (${(calc.extra_discount_percent ?? 0).toFixed(1)}%) | -${formatInr(calc.discount_amount ?? 0)} |\n`
      : "";

  const storeName = config.storeName.trim() || "Computer Retail Store";
  const storeLoc = config.storeLocationGstin.trim() || "Not Specified";

  return [
    "# OFFICIAL SALES QUOTATION",
    "",
    `**Quote ID:** \`${quoteId}\`  `,
    `**Date:** ${issuedAtLabel}  `,
    `**Valid Until:** ${validUntil} (${config.quoteValidityDays} days)`,
    "",
    "---",
    "",
    "### Store Details",
    `- **Store Name:** ${storeName}`,
    `- **Location / GSTIN:** ${storeLoc}`,
    "",
    "### Customer Details",
    `- **Name:** ${customerName}`,
    `- **Phone:** ${customerPhone}`,
    "",
    "---",
    "",
    "### Itemized Hardware & Component Breakdown (Prices Excl. GST)",
    "",
    "| # | Item ID | Model | Specifications | Availability | Qty | Unit Price (Excl. GST) | Line Total (Excl. GST) |",
    "|---:|:---|:---|:---|:---|---:|---:|---:|",
    ...itemRows,
    "",
    "### Tax & Billing Summary",
    "",
    "| Description | Amount (INR) |",
    "|:---|---:|",
    `| Subtotal (Before GST) | ${formatInr(calc.subtotal_excl_gst ?? 0)} |`,
    ...(discountRow ? [discountRow.trimEnd()] : []),
    `| Taxable Value (Before GST) | ${formatInr(calc.taxable_amount_excl_gst ?? 0)} |`,
    `| GST (${(calc.gst_rate_percent ?? 0).toFixed(1)}%) | ${formatInr(calc.gst_amount ?? 0)} |`,
    `| **Grand Total (Incl. GST)** | **${formatInr(grandTotal)}** |`,
    "",
    "### Terms & Conditions",
    `- All item prices listed in the breakdown table are **before GST**; the Grand Total includes **${(calc.gst_rate_percent ?? 0).toFixed(1)}% GST**.`,
    `- This quotation is valid for **${config.quoteValidityDays} day(s)** (until **${validUntil}**), subject to stock availability.`,
    advanceNote,
    "",
  ].join("\n");
}

export function escapeCsvCell(value: unknown): string {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatQuoteLogRowCsv(row: QuoteLogRow): string {
  return QUOTES_LOG_COLUMNS.map((col) => escapeCsvCell(row[col])).join(",");
}

export function parseCsvLines(csvContent: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;

  for (let i = 0; i < csvContent.length; i++) {
    const ch = csvContent[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvContent[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        currentRow.push(currentField);
        currentField = "";
      } else if (ch === "\r") {
        if (csvContent[i + 1] === "\n") i++;
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else if (ch === "\n") {
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else {
        currentField += ch;
      }
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }
  return rows;
}

export function parseQuotesLogCsv(csvContent: string): QuoteLogRow[] {
  const trimmed = csvContent.trim();
  if (!trimmed) return [];
  const rows = parseCsvLines(trimmed);
  if (rows.length <= 1) return [];

  const header = rows[0].map((h) => h.trim());
  const results: QuoteLogRow[] = [];

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    if (cells.length === 1 && cells[0].trim() === "") continue;
    const obj: Record<string, string> = {};
    for (let c = 0; c < header.length; c++) {
      obj[header[c]] = cells[c] ?? "";
    }
    results.push({
      quote_id: obj.quote_id ?? "",
      timestamp: obj.timestamp ?? "",
      customer_name: obj.customer_name ?? "",
      customer_phone: obj.customer_phone ?? "",
      items: obj.items ?? "",
      subtotal_before_gst: obj.subtotal_before_gst ?? "",
      discount_percent: obj.discount_percent ?? "",
      gst_rate_percent: obj.gst_rate_percent ?? "",
      gst_amount: obj.gst_amount ?? "",
      grand_total: obj.grand_total ?? "",
      advance_percent: obj.advance_percent ?? "",
      advance_amount: obj.advance_amount ?? "",
      valid_until: obj.valid_until ?? "",
      quote_file: obj.quote_file ?? "",
    });
  }

  return results.reverse();
}
