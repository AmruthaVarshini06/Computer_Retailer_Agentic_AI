import type {
  AdminInventoryItem,
  PublicInventoryItem,
  QuotationDocumentData,
  QuoteLogRow,
  QuoteStatus,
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
  "status",
  "approved_at",
  "payment_ref",
  "paid_at",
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
      stock_status: String(normalized["stock_status"] ?? "").trim() || "In Stock",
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

export function getAllPublicCatalogItems(
  records: RawInventoryRecord[],
  config: StoreConfig
): PublicInventoryItem[] {
  if (!records || records.length === 0) return [];
  return records
    .map((r) => toPublicInventoryItem(r, config.defaultMarginPercent))
    .sort(
      (a, b) =>
        a.selling_price - b.selling_price ||
        a.model_name.localeCompare(b.model_name)
    );
}

function normalizeSpecsString(specs: string): string {
  return specs
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const SPEC_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "any",
  "about",
  "all",
  "affordable",
  "alternative",
  "alternatives",
  "are",
  "at",
  "available",
  "best",
  "below",
  "budget",
  "build",
  "can",
  "catalog",
  "cheap",
  "compatible",
  "compare",
  "cost",
  "custom",
  "do",
  "find",
  "for",
  "from",
  "generate",
  "get",
  "give",
  "have",
  "hello",
  "help",
  "hi",
  "how",
  "i",
  "in",
  "is",
  "it",
  "item",
  "items",
  "list",
  "lakh",
  "lakhs",
  "less",
  "like",
  "looking",
  "max",
  "maximum",
  "me",
  "model",
  "models",
  "much",
  "most",
  "my",
  "name",
  "need",
  "of",
  "official",
  "on",
  "option",
  "options",
  "or",
  "phone",
  "please",
  "price",
  "prices",
  "product",
  "products",
  "quote",
  "quotation",
  "recommend",
  "same",
  "similar",
  "search",
  "see",
  "select",
  "show",
  "spec",
  "specs",
  "specification",
  "specifications",
  "stock",
  "store",
  "tell",
  "that",
  "the",
  "this",
  "to",
  "thousand",
  "under",
  "up",
  "upto",
  "upgrade",
  "upgrades",
  "within",
  "rupee",
  "rupees",
  "rs",
  "inr",
  "want",
  "what",
  "which",
  "with",
  "you",
  "your",
]);

export interface SearchQueryConstraints {
  category?: string;
  keyword?: string;
  maxBudget?: number;
}

const CATEGORY_SYNONYMS: Record<string, string> = {
  notebook: "laptop",
  notebooks: "laptop",
  pc: "desktop",
  pcs: "desktop",
  cpu: "processor",
  cpus: "processor",
  gpu: "graphics card",
  gpus: "graphics card",
};

const BUDGET_QUERY_REGEX =
  /\b(?:under|below|less\s+than|at\s+most|up\s+to|upto|within|max(?:imum)?(?:\s+budget)?(?:\s+(?:of|is))?|budget(?:\s+(?:of|is))?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|l|lakh|lakhs)?\b/i;

function singularSearchToken(token: string): string {
  if (token === "accessories") return "accessory";
  if (token === "series" || token === "species") return token;
  if (token.endsWith("ies") && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("ics") &&
    token !== "graphics"
  ) {
    return token.slice(0, -1);
  }
  return token;
}

export function inferSearchConstraints(
  queryText: string,
  records: RawInventoryRecord[]
): SearchQueryConstraints {
  const budgetMatch = queryText.match(BUDGET_QUERY_REGEX);
  const productQuery = queryText.replace(BUDGET_QUERY_REGEX, " ");
  const queryTokens = normalizeSpecsString(productQuery)
    .split(/\s+/)
    .filter(Boolean)
    .map(singularSearchToken);
  const queryTokenSet = new Set(queryTokens);
  const categories = Array.from(
    new Set(records.map((record) => record.category.trim()).filter(Boolean))
  );
  const matchedCategories = new Set<string>();

  for (const category of categories) {
    const categoryTokens = normalizeSpecsString(category)
      .split(/\s+/)
      .filter(Boolean)
      .map(singularSearchToken);
    if (categoryTokens.length > 0 && categoryTokens.every((token) => queryTokenSet.has(token))) {
      matchedCategories.add(category);
    }
  }

  const categoryNames = new Map(
    categories.map((category) => [
      normalizeSpecsString(category)
        .split(/\s+/)
        .map(singularSearchToken)
        .join(" "),
      category,
    ])
  );
  for (const [alias, target] of Object.entries(CATEGORY_SYNONYMS)) {
    if (!queryTokenSet.has(alias)) continue;
    const targetKey = normalizeSpecsString(target)
      .split(/\s+/)
      .map(singularSearchToken)
      .join(" ");
    const targetCategory = categoryNames.get(targetKey);
    if (targetCategory) matchedCategories.add(targetCategory);
  }

  let category =
    matchedCategories.size === 1 ? Array.from(matchedCategories)[0] : undefined;
  const hasCapacitySpec = queryTokens.some(
    (token) =>
      /^\d+(?:gb|tb|mhz|ghz)$/.test(token) ||
      ["ddr3", "ddr4", "ddr5"].includes(token)
  );
  if (
    category &&
    ["ram", "memory", "storage", "ssd", "hdd"].includes(
      normalizeSpecsString(category)
    ) &&
    hasCapacitySpec
  ) {
    category = undefined;
  }

  const catalogTokens = new Set(
    records
      .flatMap((record) => [
        record.item_id,
        record.category,
        record.model_name,
        record.specs,
      ])
      .flatMap((value) => normalizeSpecsString(value).split(/\s+/))
  );
  const keywordTokens = queryTokens.filter((token) => {
    if (
      SPEC_STOP_WORDS.has(token) ||
      /^\d+(?:k|thousand|l|lakh|lakhs)$/.test(token)
    ) {
      return false;
    }
    return catalogTokens.has(token);
  });
  if (!category && keywordTokens.length > 0) {
    const matchedItemCategories = new Set(
      records
        .filter((record) => {
          const itemTokens = new Set(
            normalizeSpecsString(
              `${record.item_id} ${record.category} ${record.model_name} ${record.specs}`
            ).split(/\s+/)
          );
          return keywordTokens.every((token) => itemTokens.has(token));
        })
        .map((record) => record.category.trim())
        .filter(Boolean)
    );
    if (matchedItemCategories.size === 1) {
      category = Array.from(matchedItemCategories)[0];
    }
  }
  const keyword = Array.from(new Set(keywordTokens)).join(" ") || undefined;

  let maxBudget: number | undefined;
  if (budgetMatch) {
    const amount = Number(budgetMatch[1].replace(/,/g, ""));
    const unit = (budgetMatch[2] ?? "").toLowerCase();
    const multiplier =
      unit === "k" || unit === "thousand"
        ? 1_000
        : unit === "l" || unit === "lakh" || unit === "lakhs"
          ? 100_000
          : 1;
    const parsedBudget = amount * multiplier;
    if (Number.isFinite(parsedBudget)) maxBudget = parsedBudget;
  }

  return { category, keyword, maxBudget };
}

export function findSameSpecificationMatches(
  records: RawInventoryRecord[],
  config: StoreConfig,
  params: {
    queryText?: string;
    seedItems?: PublicInventoryItem[];
    category?: string | null;
    keyword?: string | null;
    maxBudget?: number | null;
  }
): PublicInventoryItem[] {
  const allPublic = getAllPublicCatalogItems(records, config);
  if (allPublic.length === 0) return [];

  const resultById = new Map<string, PublicInventoryItem>();
  const seedItems = params.seedItems ?? [];

  for (const seed of seedItems) {
    resultById.set(seed.item_id, seed);
  }

  // 1. Expand to ALL products that share the exact same normalized specifications as any seed item
  const seedNormalizedSpecs = new Set(
    seedItems
      .map((it) => normalizeSpecsString(it.specs))
      .filter((s) => s.length > 0)
  );
  if (seedNormalizedSpecs.size > 0) {
    for (const item of allPublic) {
      const norm = normalizeSpecsString(item.specs);
      if (norm && seedNormalizedSpecs.has(norm)) {
        resultById.set(item.item_id, item);
      }
    }
  }

  // 2. Also match catalog products against specification tokens present in the customer query
  const rawQuery = (params.queryText ?? "").trim().toLowerCase();
  if (rawQuery) {
    const tokens = rawQuery
      .split(/[\s/,;|()+]+/)
      .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
      .filter((t) => t.length >= 2 && !SPEC_STOP_WORDS.has(t));

    // Keep tokens that actually appear in at least one product's specs, category, or model_name
    const catalogSpecTokens = tokens.filter((tok) =>
      allPublic.some((it) =>
        `${it.category} ${it.model_name} ${it.specs} ${it.item_id}`
          .toLowerCase()
          .includes(tok)
      )
    );

    if (catalogSpecTokens.length > 0) {
      // Primary: items matching ALL specification tokens from the query
      let matchedByTokens = allPublic.filter((it) => {
        const hay =
          `${it.category} ${it.model_name} ${it.specs} ${it.item_id}`.toLowerCase();
        return catalogSpecTokens.every((tok) => hay.includes(tok));
      });

      // Fallback: if no single item contains every token, include items with highest spec overlap
      if (matchedByTokens.length === 0 && catalogSpecTokens.length > 1) {
        const scored = allPublic
          .map((it) => {
            const hay =
              `${it.category} ${it.model_name} ${it.specs} ${it.item_id}`.toLowerCase();
            const hits = catalogSpecTokens.filter((tok) => hay.includes(tok)).length;
            return { it, hits };
          })
          .filter((entry) => entry.hits > 0);
        if (scored.length > 0) {
          const maxHits = Math.max(...scored.map((s) => s.hits));
          const minHits = Math.max(1, maxHits);
          matchedByTokens = scored
            .filter((s) => s.hits >= minHits)
            .map((s) => s.it);
        }
      }

      for (const item of matchedByTokens) {
        resultById.set(item.item_id, item);
      }

      // Include any other catalog product sharing the exact same normalized specs
      const matchedSpecs = new Set(
        matchedByTokens
          .map((it) => normalizeSpecsString(it.specs))
          .filter((s) => s.length > 0)
      );
      for (const item of allPublic) {
        if (matchedSpecs.has(normalizeSpecsString(item.specs))) {
          resultById.set(item.item_id, item);
        }
      }
    }
  }

  const inferred = inferSearchConstraints(params.queryText ?? "", records);
  const category =
    params.category === null
      ? undefined
      : params.category?.trim() || inferred.category;
  const keyword = params.keyword?.trim() || undefined;
  const maxBudget =
    params.maxBudget === null
      ? undefined
      : params.maxBudget ?? inferred.maxBudget;
  const keywordTokens = keyword
    ? normalizeSpecsString(keyword).split(/\s+/).filter(Boolean)
    : [];

  return Array.from(resultById.values())
    .filter((item) => {
      if (
        category &&
        normalizeSpecsString(item.category) !== normalizeSpecsString(category)
      ) {
        return false;
      }
      if (
        keywordTokens.length > 0 &&
        !keywordTokens.every((token) =>
          normalizeSpecsString(
            `${item.item_id} ${item.category} ${item.model_name} ${item.specs}`
          ).includes(token)
        )
      ) {
        return false;
      }
      return maxBudget === undefined || item.selling_price <= maxBudget;
    })
    .sort(
      (a, b) =>
        a.selling_price - b.selling_price ||
        a.model_name.localeCompare(b.model_name)
    );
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
    items,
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

export function buildQuotationDocumentData(params: {
  quoteId: string;
  issuedAt: string;
  validUntil: string;
  customerName: string;
  customerPhone: string;
  config: StoreConfig;
  calc: TaxCalculationResult;
}): QuotationDocumentData {
  const {
    quoteId,
    issuedAt,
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

  const hasOnDemand = items.some((it) => {
    const statusLower = it.stock_status.toLowerCase();
    return (
      !statusLower.includes("in stock") &&
      (statusLower.includes("out") ||
        statusLower.includes("demand") ||
        statusLower.includes("order") ||
        !statusLower.includes("stock"))
    );
  });

  return {
    quoteId,
    issuedAt,
    validUntil,
    validityDays: config.quoteValidityDays,
    storeName: config.storeName.trim() || "Computer Retail Store",
    storeLocationGstin: config.storeLocationGstin.trim() || "Not Specified",
    customerName,
    customerPhone,
    items,
    subtotalExclGst: calc.subtotal_excl_gst ?? 0,
    extraDiscountPercent: calc.extra_discount_percent ?? 0,
    discountAmount: calc.discount_amount ?? 0,
    taxableAmountExclGst: calc.taxable_amount_excl_gst ?? 0,
    gstRatePercent: calc.gst_rate_percent ?? 0,
    gstAmount: calc.gst_amount ?? 0,
    grandTotalInclGst: grandTotal,
    advancePercent: advancePct,
    advanceAmount,
    hasOnDemand,
    status: "Pending Approval",
    approvedAt: null,
    paymentMethod: null,
    paymentRef: null,
    paidAt: null,
  };
}

export function canProceedToPayment(status: QuoteStatus): boolean {
  return status === "Approved";
}

export function isQuoteVisibleToCustomer(
  quote: QuotationDocumentData | null
): boolean {
  return quote !== null && quote.status !== "Paid";
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildQuotationDocumentHtml(doc: QuotationDocumentData): string {
  const itemRows = doc.items
    .map(
      (it, idx) => `<tr>
        <td>${idx + 1}</td>
        <td><code>${escapeHtml(it.item_id)}</code></td>
        <td><strong>${escapeHtml(it.model_name)}</strong><br><small>${escapeHtml(it.specs)}</small></td>
        <td>${escapeHtml(it.stock_status)}</td>
        <td style="text-align:right">${it.quantity}</td>
        <td style="text-align:right">${escapeHtml(formatInr(it.unit_selling_price_excl_gst))}</td>
        <td style="text-align:right">${escapeHtml(formatInr(it.line_total_excl_gst))}</td>
      </tr>`
    )
    .join("\n");

  const discountRow =
    doc.discountAmount > 0
      ? `<tr><td>Extra Discount (${doc.extraDiscountPercent.toFixed(1)}%)</td><td style="text-align:right">-${escapeHtml(formatInr(doc.discountAmount))}</td></tr>`
      : "";

  const paymentRow = doc.paymentRef
    ? `<p><strong>Payment Reference:</strong> ${escapeHtml(doc.paymentRef)} (${escapeHtml(doc.paymentMethod ?? "")}, ${escapeHtml(doc.paidAt ?? "")})</p>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Quotation ${escapeHtml(doc.quoteId)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; max-width: 820px; margin: 32px auto; padding: 0 20px; line-height: 1.5; }
  .header { display: flex; justify-content: space-between; border-bottom: 2px solid #0f172a; padding-bottom: 16px; margin-bottom: 20px; }
  table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13px; }
  th, td { border-bottom: 1px solid #e2e8f0; padding: 8px; text-align: left; vertical-align: top; }
  th { background: #f8fafc; font-weight: 600; }
  .summary { width: 340px; margin-left: auto; }
  .terms { margin-top: 24px; font-size: 13px; color: #334155; border-top: 1px solid #e2e8f0; padding-top: 12px; }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1 style="margin:0;font-size:20px;">OFFICIAL SALES QUOTATION</h1>
      <p style="margin:4px 0 0 0;"><strong>${escapeHtml(doc.storeName)}</strong><br>${escapeHtml(doc.storeLocationGstin)}</p>
    </div>
    <div style="text-align:right;font-size:13px;">
      <div><strong>Quote ID:</strong> ${escapeHtml(doc.quoteId)}</div>
      <div><strong>Issued:</strong> ${escapeHtml(doc.issuedAt)}</div>
      <div><strong>Valid Until:</strong> ${escapeHtml(doc.validUntil)} (${doc.validityDays} days)</div>
      <div><strong>Order Status:</strong> ${escapeHtml(doc.status)}</div>
    </div>
  </div>
  <div>
    <p><strong>Customer:</strong> ${escapeHtml(doc.customerName)} · <strong>Phone:</strong> ${escapeHtml(doc.customerPhone)}</p>
    ${paymentRow}
  </div>
  <table>
    <thead>
      <tr><th>#</th><th>Item ID</th><th>Model & Specifications</th><th>Availability</th><th style="text-align:right">Qty</th><th style="text-align:right">Unit (Excl. GST)</th><th style="text-align:right">Total (Excl. GST)</th></tr>
    </thead>
    <tbody>${itemRows}</tbody>
  </table>
  <table class="summary">
    <tr><td>Subtotal (Before GST)</td><td style="text-align:right">${escapeHtml(formatInr(doc.subtotalExclGst))}</td></tr>
    ${discountRow}
    <tr><td>Taxable Value</td><td style="text-align:right">${escapeHtml(formatInr(doc.taxableAmountExclGst))}</td></tr>
    <tr><td>GST (${doc.gstRatePercent.toFixed(1)}%)</td><td style="text-align:right">${escapeHtml(formatInr(doc.gstAmount))}</td></tr>
    <tr><th>Grand Total (Incl. GST)</th><th style="text-align:right">${escapeHtml(formatInr(doc.grandTotalInclGst))}</th></tr>
  </table>
  <div class="terms">
    <p>All item prices in the breakdown table are before GST; Grand Total includes ${doc.gstRatePercent.toFixed(1)}% GST.</p>
    <p>On-Demand Advance Policy (${doc.advancePercent.toFixed(0)}%): ${escapeHtml(formatInr(doc.advanceAmount))} ${doc.hasOnDemand ? "required to confirm special-order procurement." : "applicable if any item requires special ordering."}</p>
  </div>
</body>
</html>`;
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

export function serializeQuotesLogCsv(rows: QuoteLogRow[]): string {
  const header = QUOTES_LOG_COLUMNS.join(",");
  if (rows.length === 0) return `${header}\n`;
  // Stored chronologically oldest -> newest in CSV; input rows may be newest-first
  const lines = rows.map((r) => formatQuoteLogRowCsv(r));
  return `${header}\n${lines.join("\n")}\n`;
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
      status: obj.status || "Pending Approval",
      approved_at: obj.approved_at ?? "",
      payment_ref: obj.payment_ref ?? "",
      paid_at: obj.paid_at ?? "",
      quote_file: obj.quote_file ?? "",
    });
  }

  return results.reverse();
}
