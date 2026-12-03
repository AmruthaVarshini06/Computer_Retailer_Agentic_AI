import test from "node:test";
import assert from "node:assert/strict";
import {
  buildQuotationDocumentData,
  buildQuotationDocumentHtml,
  calculatePriceWithTax,
  calculateSellingPrice,
  canProceedToPayment,
  computeEffectiveMargin,
  createDefaultStoreConfig,
  findSameSpecificationMatches,
  formatQuoteLogRowCsv,
  getAllPublicCatalogItems,
  isQuoteVisibleToCustomer,
  inferSearchConstraints,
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

test("buildQuotationDocumentData and HTML omit buy_price and margin_percent and start Pending Approval", () => {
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
  const doc = buildQuotationDocumentData({
    quoteId: "QT-20261130-001",
    issuedAt: "2026-11-30 12:00",
    validUntil: "2026-12-05",
    customerName: "Aarav Sharma",
    customerPhone: "+91 9876543210",
    config: cfg,
    calc,
  });

  assert.equal(doc.status, "Pending Approval");
  assert.equal(canProceedToPayment(doc.status), false);
  assert.equal(canProceedToPayment("Approved"), true);
  assert.equal(canProceedToPayment("Rejected"), false);
  assert.equal(canProceedToPayment("Paid"), false);
  assert.equal(isQuoteVisibleToCustomer(doc), true);

  const paidDoc = { ...doc, status: "Paid" as const };
  assert.equal(isQuoteVisibleToCustomer(paidDoc), false);

  const html = buildQuotationDocumentHtml(doc);
  assert.ok(html.includes("Deccan Systems"));
  assert.ok(html.includes("Aarav Sharma"));
  assert.ok(html.includes("₹28,000.00"));
  assert.ok(html.includes("₹33,040.00"));
  assert.equal(html.includes("25000"), false);
  assert.equal(html.includes("buy_price"), false);
  assert.equal(html.includes("margin_percent"), false);
});

test("quotes_log.csv formatting and parsing round-trip cleanly with status fields", () => {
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
    status: "Approved",
    approved_at: "2026-11-30 12:05:00",
    payment_ref: "",
    paid_at: "",
    quote_file: "quotes/QT-1.html",
  });

  const parsed = parseQuotesLogCsv(`${header}\n${row}\n`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].customer_name, "Priya, Nair");
  assert.equal(parsed[0].status, "Approved");
  assert.equal(parsed[0].approved_at, "2026-11-30 12:05:00");
});

test("getAllPublicCatalogItems returns all products sorted without private buy_price or margin", () => {
  const cfg = createDefaultStoreConfig();
  const { records } = parseRawInventoryRows([
    {
      item_id: "LP-2",
      category: "Laptop",
      model_name: "IdeaPad Slim 5",
      specs: "Core i5 13th Gen / 16GB RAM / 512GB NVMe",
      buy_price: 45000,
      margin_percent: 10,
      stock_status: "In Stock",
    },
    {
      item_id: "SSD-1",
      category: "Storage",
      model_name: "NVMe 1TB",
      specs: "PCIe Gen4",
      buy_price: 5000,
      margin_percent: 10,
      stock_status: "In Stock",
    },
  ]);

  const all = getAllPublicCatalogItems(records, cfg);
  assert.equal(all.length, 2);
  assert.equal(all[0].item_id, "SSD-1");
  assert.equal(all[1].item_id, "LP-2");
  const serialized = JSON.stringify(all);
  assert.equal(serialized.includes("buy_price"), false);
  assert.equal(serialized.includes("margin_percent"), false);
});

test("findSameSpecificationMatches returns all products sharing identical specs or matching query specs", () => {
  const cfg = createDefaultStoreConfig();
  const { records } = parseRawInventoryRows([
    {
      item_id: "LP-101",
      category: "Laptop",
      model_name: "ThinkBook 14",
      specs: "Intel Core i5-1335U / 16GB RAM / 512GB NVMe",
      buy_price: 40000,
      margin_percent: 10,
      stock_status: "In Stock",
    },
    {
      item_id: "LP-102",
      category: "Laptop",
      model_name: "HP Pavilion 14",
      specs: "Intel Core i5-1335U / 16GB RAM / 512GB NVMe",
      buy_price: 41000,
      margin_percent: 10,
      stock_status: "In Stock",
    },
    {
      item_id: "LP-103",
      category: "Laptop",
      model_name: "Acer Aspire 5",
      specs: "Intel Core i3-1305U / 8GB RAM / 512GB NVMe",
      buy_price: 30000,
      margin_percent: 10,
      stock_status: "In Stock",
    },
  ]);

  // Seed item LP-101 should pull in LP-102 (identical normalized specs)
  const lp101 = getAllPublicCatalogItems(records, cfg).find(
    (x) => x.item_id === "LP-101"
  )!;
  const sameSpecPeers = findSameSpecificationMatches(records, cfg, {
    queryText: "Tell me about ThinkBook 14",
    seedItems: [lp101],
  });
  assert.deepEqual(
    sameSpecPeers.map((x) => x.item_id).sort(),
    ["LP-101", "LP-102"]
  );

  // Spec query for 16GB RAM 512GB NVMe returns both 16GB models, not 8GB LP-103
  const specQueryMatches = findSameSpecificationMatches(records, cfg, {
    queryText: "laptop with 16GB RAM and 512GB NVMe",
    seedItems: [],
  });
  assert.deepEqual(
    specQueryMatches.map((x) => x.item_id).sort(),
    ["LP-101", "LP-102"]
  );
});

test("inferSearchConstraints keeps category/spec and budget requests scoped", () => {
  const { records } = parseRawInventoryRows([
    {
      item_id: "LP-1",
      category: "Laptop",
      model_name: "ThinkBook 14",
      specs: "Intel Core i5 / 16GB RAM / 512GB NVMe",
      buy_price: 40000,
      margin_percent: 0,
    },
    {
      item_id: "DT-1",
      category: "Desktop",
      model_name: "Office PC",
      specs: "Intel Core i5 / 16GB RAM / 512GB NVMe",
      buy_price: 35000,
      margin_percent: 0,
    },
    {
      item_id: "RAM-1",
      category: "RAM",
      model_name: "16GB DDR4 Kit",
      specs: "16GB DDR4",
      buy_price: 3000,
      margin_percent: 0,
    },
  ]);

  assert.deepEqual(inferSearchConstraints("laptops under ₹50,000", records), {
    category: "Laptop",
    keyword: "laptop",
    maxBudget: 50000,
  });
  assert.deepEqual(inferSearchConstraints("ThinkBook 14 under 50k", records), {
    category: "Laptop",
    keyword: "thinkbook 14",
    maxBudget: 50000,
  });
  assert.deepEqual(inferSearchConstraints("under 50k", records), {
    category: undefined,
    keyword: undefined,
    maxBudget: 50000,
  });
  assert.deepEqual(inferSearchConstraints("16GB RAM under 50k", records), {
    category: undefined,
    keyword: "16gb ram",
    maxBudget: 50000,
  });
});

test("similar-product expansion stays in the requested category and budget", () => {
  const cfg = createDefaultStoreConfig();
  const { records } = parseRawInventoryRows([
    {
      item_id: "LP-1",
      category: "Laptop",
      model_name: "ThinkBook 14",
      specs: "Intel Core i5 / 16GB RAM / 512GB NVMe",
      buy_price: 40000,
      margin_percent: 0,
    },
    {
      item_id: "LP-2",
      category: "Laptop",
      model_name: "HP Pavilion 14",
      specs: "Intel Core i5 / 16GB RAM / 512GB NVMe",
      buy_price: 45000,
      margin_percent: 0,
    },
    {
      item_id: "LP-3",
      category: "Laptop",
      model_name: "Premium Laptop",
      specs: "Intel Core i7 / 32GB RAM / 1TB NVMe",
      buy_price: 55000,
      margin_percent: 0,
    },
    {
      item_id: "DT-1",
      category: "Desktop",
      model_name: "Office PC",
      specs: "Intel Core i5 / 16GB RAM / 512GB NVMe",
      buy_price: 35000,
      margin_percent: 0,
    },
  ]);
  const seed = getAllPublicCatalogItems(records, cfg).find(
    (item) => item.item_id === "LP-1"
  )!;

  const similar = findSameSpecificationMatches(records, cfg, {
    queryText: "similar products",
    seedItems: [seed],
    category: "Laptop",
    keyword: null,
    maxBudget: 50000,
  });

  assert.deepEqual(
    similar.map((item) => item.item_id).sort(),
    ["LP-1", "LP-2"]
  );
});

test("parseRawInventoryRows defaults missing or blank stock_status to In Stock", () => {
  const parsed = parseRawInventoryRows([
    {
      item_id: "LAP-001",
      category: "Laptop",
      model_name: "Lenovo IdeaPad Slim 3",
      specs: "Intel Core i5 12th Gen / 16GB RAM / 512GB SSD",
      buy_price: 42000,
      margin_percent: 8,
    },
  ]);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].stock_status, "In Stock");
});
