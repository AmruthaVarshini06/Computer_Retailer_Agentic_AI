import test from "node:test";
import assert from "node:assert/strict";
import {
  buildQuotationMarkdown,
  calculatePriceWithTax,
  calculateSellingPrice,
  computeEffectiveMargin,
  createDefaultStoreConfig,
  formatQuoteLogRowCsv,
  parseQuotesLogCsv,
  parseRawInventoryRows,
  QUOTES_LOG_COLUMNS,
  searchDataset,
} from "./storeEngine.ts";

test("computeEffectiveMargin uses row margin when present and falls back to default", () => {
  assert.equal(computeEffectiveMargin(14, 10), 14);
  assert.equal(computeEffectiveMargin(null, 10), 10);
  assert.equal(computeEffectiveMargin(undefined, 12), 12);
});

test("calculateSellingPrice computes accurate selling price", () => {
  assert.equal(calculateSellingPrice(40000, 10), 44000);
  assert.equal(calculateSellingPrice(5000, 12.5), 5625);
});

test("searchDataset returns no_dataset when inventory is empty", () => {
  const cfg = createDefaultStoreConfig();
  const res = searchDataset([], cfg, { keyword: "laptop" });
  assert.equal(res.status, "no_dataset");
  assert.equal(res.items.length, 0);
});

test("searchDataset enforces privacy by stripping buy_price and margin_percent", () => {
  const cfg = createDefaultStoreConfig();
  cfg.defaultMarginPercent = 10;

  const parsed = parseRawInventoryRows([
    {
      item_id: "LP-101",
      category: "Laptop",
      model_name: "ThinkBook 14",
      specs: "i5 16GB 512GB",
      buy_price: 40000,
      margin_percent: 15,
      stock_status: "In Stock",
    },
    {
      item_id: "SSD-201",
      category: "Storage",
      model_name: "NVMe 1TB",
      specs: "Gen4 PCIe",
      buy_price: 5000,
      margin_percent: "",
      stock_status: "On-Demand",
    },
  ]);

  assert.equal(parsed.error, undefined);
  assert.equal(parsed.records.length, 2);

  const searchRes = searchDataset(parsed.records, cfg, { max_budget: 50000 });
  assert.equal(searchRes.status, "ok");
  assert.equal(searchRes.count, 2);

  const serialized = JSON.stringify(searchRes);
  assert.equal(serialized.includes("buy_price"), false);
  assert.equal(serialized.includes("margin_percent"), false);
  assert.equal(serialized.includes("40000"), false);

  const laptop = searchRes.items.find((i) => i.item_id === "LP-101");
  assert.ok(laptop);
  assert.equal(laptop.selling_price, 46000);

  const ssd = searchRes.items.find((i) => i.item_id === "SSD-201");
  assert.ok(ssd);
  assert.equal(ssd.selling_price, 5500);
});

test("calculatePriceWithTax computes multi-item quantities, discount, and GST", () => {
  const cfg = createDefaultStoreConfig();
  cfg.defaultMarginPercent = 10;
  cfg.gstRatePercent = 18;

  const { records } = parseRawInventoryRows([
    {
      item_id: "RAM-1",
      category: "RAM",
      model_name: "DDR5 16GB",
      specs: "5600MHz",
      buy_price: 4000,
      margin_percent: 10,
      stock_status: "In Stock",
    },
  ]);

  const calc = calculatePriceWithTax(records, cfg, {
    item_ids: ["RAM-1", "RAM-1"],
    extra_discount_percent: 5,
  });

  assert.equal(calc.status, "ok");
  assert.equal(calc.subtotal_excl_gst, 8800);
  assert.equal(calc.discount_amount, 440);
  assert.equal(calc.taxable_amount_excl_gst, 8360);
  assert.equal(calc.gst_amount, 1504.8);
  assert.equal(calc.grand_total_incl_gst, 9864.8);

  const serialized = JSON.stringify(calc);
  assert.equal(serialized.includes("buy_price"), false);
  assert.equal(serialized.includes("margin_percent"), false);
});

test("buildQuotationMarkdown omits buy_price and margin_percent while including store and GST details", () => {
  const cfg = {
    storeName: "Deccan Systems",
    storeLocationGstin: "Hyderabad · GSTIN 36ABCDE1234F1Z2",
    defaultMarginPercent: 10,
    gstRatePercent: 18,
    quoteValidityDays: 5,
    onDemandAdvancePercent: 25,
  };

  const { records } = parseRawInventoryRows([
    {
      item_id: "GPU-9",
      category: "GPU",
      model_name: "RTX 4060",
      specs: "8GB GDDR6",
      buy_price: 25000,
      margin_percent: 12,
      stock_status: "On-Demand",
    },
  ]);

  const calc = calculatePriceWithTax(records, cfg, { item_ids: ["GPU-9"] });
  const md = buildQuotationMarkdown({
    quoteId: "QT-20261130-001",
    issuedAtLabel: "2026-11-30 12:00",
    validUntil: "2026-12-05",
    customerName: "Aarav Sharma",
    customerPhone: "+91 9876543210",
    config: cfg,
    calc,
  });

  assert.ok(md.includes("Deccan Systems"));
  assert.ok(md.includes("Aarav Sharma"));
  assert.ok(md.includes("₹28,000.00"));
  assert.ok(md.includes("₹33,040.00"));
  assert.ok(md.includes("25%"));
  assert.equal(md.includes("25000"), false);
  assert.equal(md.includes("buy_price"), false);
  assert.equal(md.includes("margin_percent"), false);
});

test("quotes_log.csv formatting and parsing round-trip cleanly", () => {
  const header = QUOTES_LOG_COLUMNS.join(",");
  const row = formatQuoteLogRowCsv({
    quote_id: "QT-1",
    timestamp: "2026-11-30 12:00:00",
    customer_name: "Priya, Nair",
    customer_phone: "9876501234",
    items: "LP-101 x1; RAM-1 x2",
    subtotal_before_gst: "50000",
    discount_percent: "0",
    gst_rate_percent: "18",
    gst_amount: "9000",
    grand_total: "59000",
    advance_percent: "20",
    advance_amount: "11800",
    valid_until: "2026-12-03",
    quote_file: "quotes/QT-1.md",
  });

  const parsed = parseQuotesLogCsv(`${header}\n${row}\n`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].customer_name, "Priya, Nair");
  assert.equal(parsed[0].grand_total, "59000");
});
