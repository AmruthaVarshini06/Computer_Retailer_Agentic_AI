import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import multer from "multer";
import * as XLSX from "xlsx";
import {
  type FunctionDeclaration,
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type Content,
  type Part,
} from "@google/genai";
import {
  buildQuotationDocumentData,
  buildQuotationDocumentHtml,
  calculatePriceWithTax,
  canProceedToPayment,
  createDefaultStoreConfig,
  findSameSpecificationMatches,
  formatInr,
  formatQuoteLogRowCsv,
  getAllPublicCatalogItems,
  inferSearchConstraints,
  parseQuotesLogCsv,
  parseRawInventoryRows,
  QUOTES_LOG_COLUMNS,
  searchDataset,
  serializeQuotesLogCsv,
  toAdminInventoryItems,
} from "./src/server/storeEngine.ts";
import type {
  ChatTurnMessage,
  PublicInventoryItem,
  QuotationDocumentData,
  QuoteLogRow,
  QuoteStatus,
  RawInventoryRecord,
  StoreConfig,
} from "./src/shared/types.ts";

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = "gemini-4-hydrogen";
const ADMIN_PIN = process.env.ADMIN_PIN?.trim() || "1234";

const QUOTES_DIR = path.resolve(process.cwd(), "quotes");
const QUOTES_LOG_PATH = path.resolve(process.cwd(), "quotes_log.csv");

// Live in-memory store state (zero hardcoded inventory)
let storeConfig: StoreConfig = createDefaultStoreConfig();
let inventoryRecords: RawInventoryRecord[] = [];
let latestQuote: QuotationDocumentData | null = null;
const quotesById = new Map<string, QuotationDocumentData>();
const activeAdminTokens = new Set<string>();

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function nowFormatted(): {
  dateStr: string;
  timeStr: string;
  fullStr: string;
  compact: string;
} {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const secStr = pad(now.getSeconds());
  return {
    dateStr,
    timeStr,
    fullStr: `${dateStr} ${timeStr}:${secStr}`,
    compact: `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${secStr}`,
  };
}

function appendQuoteLog(row: QuoteLogRow): void {
  if (fs.existsSync(QUOTES_LOG_PATH) && fs.statSync(QUOTES_LOG_PATH).size > 0) {
    const existingCsv = fs.readFileSync(QUOTES_LOG_PATH, "utf-8");
    const firstLine = (existingCsv.split(/\r?\n/, 1)[0] ?? "").trim();
    const expectedHeader = QUOTES_LOG_COLUMNS.join(",");
    if (firstLine !== expectedHeader) {
      const existingChronological = [...parseQuotesLogCsv(existingCsv)].reverse();
      fs.writeFileSync(
        QUOTES_LOG_PATH,
        serializeQuotesLogCsv([...existingChronological, row]),
        "utf-8"
      );
      return;
    }
    fs.appendFileSync(QUOTES_LOG_PATH, `${formatQuoteLogRowCsv(row)}\n`, "utf-8");
    return;
  }
  const content = `${QUOTES_LOG_COLUMNS.join(",")}\n${formatQuoteLogRowCsv(row)}\n`;
  fs.writeFileSync(QUOTES_LOG_PATH, content, "utf-8");
}

function readQuotesLog(): QuoteLogRow[] {
  if (!fs.existsSync(QUOTES_LOG_PATH)) return [];
  try {
    const csv = fs.readFileSync(QUOTES_LOG_PATH, "utf-8");
    return parseQuotesLogCsv(csv);
  } catch {
    return [];
  }
}

function updateQuoteLogStatus(
  quoteId: string,
  updates: {
    status: QuoteStatus;
    approved_at?: string;
    payment_ref?: string;
    paid_at?: string;
  }
): boolean {
  const rowsNewestFirst = readQuotesLog();
  if (rowsNewestFirst.length === 0) return false;

  const rows = [...rowsNewestFirst].reverse();
  let matched = false;
  for (const row of rows) {
    if (row.quote_id === quoteId) {
      row.status = updates.status;
      if (updates.approved_at !== undefined) row.approved_at = updates.approved_at;
      if (updates.payment_ref !== undefined) row.payment_ref = updates.payment_ref;
      if (updates.paid_at !== undefined) row.paid_at = updates.paid_at;
      matched = true;
    }
  }

  if (matched) {
    fs.writeFileSync(QUOTES_LOG_PATH, serializeQuotesLogCsv(rows), "utf-8");
  }
  return matched;
}

function writeQuoteHtmlDocument(doc: QuotationDocumentData): string {
  fs.mkdirSync(QUOTES_DIR, { recursive: true });
  const filename = `${doc.quoteId}.html`;
  const quoteFilePath = path.join(QUOTES_DIR, filename);
  fs.writeFileSync(quoteFilePath, buildQuotationDocumentHtml(doc), "utf-8");
  return `quotes/${filename}`;
}

function executeGenerateQuotation(args: {
  customer_name?: string;
  customer_phone?: string;
  item_ids?: string[];
  extra_discount_percent?: number;
}): { result: string } {
  const customerName = String(args.customer_name ?? "").trim();
  const customerPhone = String(args.customer_phone ?? "").trim();

  if (!customerName || !customerPhone) {
    return {
      result:
        "ERROR: Both customer_name and customer_phone are required before generating a quotation. Please ask the customer for their name and phone number first.",
    };
  }

  const itemIds = Array.isArray(args.item_ids)
    ? args.item_ids.map((id) => String(id))
    : [];
  const extraDiscount = Number(args.extra_discount_percent ?? 0);

  const calc = calculatePriceWithTax(inventoryRecords, storeConfig, {
    item_ids: itemIds,
    extra_discount_percent: extraDiscount,
  });

  if (calc.status !== "ok") {
    return {
      result: `ERROR: Could not generate quotation: ${calc.message ?? "Unknown error"}`,
    };
  }

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = nowFormatted();
  const hexSuffix = crypto.randomBytes(2).toString("hex").toUpperCase();
  const quoteId = `QT-${stamp.compact}-${hexSuffix}`;

  const validDate = new Date(
    now.getTime() + storeConfig.quoteValidityDays * 24 * 60 * 60 * 1000
  );
  const validUntil = `${validDate.getFullYear()}-${pad(validDate.getMonth() + 1)}-${pad(validDate.getDate())}`;
  const issuedAtLabel = `${stamp.dateStr} ${stamp.timeStr}`;

  const doc = buildQuotationDocumentData({
    quoteId,
    issuedAt: issuedAtLabel,
    validUntil,
    customerName,
    customerPhone,
    config: storeConfig,
    calc,
  });

  const relFile = writeQuoteHtmlDocument(doc);
  const itemsSummary = doc.items
    .map((it) => `${it.item_id} x${it.quantity}`)
    .join("; ");

  appendQuoteLog({
    quote_id: quoteId,
    timestamp: stamp.fullStr,
    customer_name: customerName,
    customer_phone: customerPhone,
    items: itemsSummary,
    subtotal_before_gst: String(doc.subtotalExclGst),
    discount_percent: String(doc.extraDiscountPercent),
    gst_rate_percent: String(doc.gstRatePercent),
    gst_amount: String(doc.gstAmount),
    grand_total: String(doc.grandTotalInclGst),
    advance_percent: String(doc.advancePercent),
    advance_amount: String(doc.advanceAmount),
    valid_until: validUntil,
    status: doc.status,
    approved_at: "",
    payment_ref: "",
    paid_at: "",
    quote_file: relFile,
  });

  quotesById.set(quoteId, doc);
  latestQuote = doc;

  return {
    result: [
      "Quotation generated successfully and displayed directly as a Quotation Document in the customer panel.",
      `Quote ID: ${quoteId}`,
      `Customer: ${customerName} (${customerPhone})`,
      `Subtotal (Before GST): ${formatInr(doc.subtotalExclGst)}`,
      `GST (${doc.gstRatePercent.toFixed(1)}%): ${formatInr(doc.gstAmount)}`,
      `Grand Total (Incl. GST): ${formatInr(doc.grandTotalInclGst)}`,
      `Valid Until: ${validUntil}`,
      `Order Status: ${doc.status} (Customer can proceed to payment once the Store Owner approves the order in Admin.)`,
    ].join("\n"),
  };
}

function buildSystemInstruction(): string {
  const hasDataset = inventoryRecords.length > 0;
  const storeName = storeConfig.storeName.trim() || "our computer retail store";
  const storeLoc =
    storeConfig.storeLocationGstin.trim() || "Location/GSTIN pending setup";

  const catalogInstruction = hasDataset
    ? "An inventory dataset IS currently uploaded. Whenever the customer states requirements (budget, use case, laptop, PC, or upgrade), ALWAYS call `search_dataset` first to retrieve matching options from the dataset, present the top matching options clearly, and invite the customer to pick an option or ask for a GST quotation."
    : "NO inventory dataset is uploaded yet. If a customer asks about products, prices, or quotes, politely ask them to check back shortly while the store updates its catalog. Do NOT invent or suggest any products or prices.";

  return [
    `You are a helpful, trustworthy computer retail sales advisor at ${storeName} (${storeLoc}).`,
    "",
    "STRICT RULES:",
    "1. ZERO FABRICATION: Strictly use ONLY items returned by `search_dataset` from the store's uploaded dataset. Never invent models, specs, stock, or prices from general knowledge.",
    `2. CATALOG STATUS: ${catalogInstruction}`,
    "3. PRIVACY PROTECTION: Never mention, estimate, or reveal wholesale buy prices, purchase costs, or profit margins—even if directly asked.",
    `4. GST CLARITY: Always explicitly clarify whether quoted prices are BEFORE GST (excl. GST) or AFTER GST (incl. ${storeConfig.gstRatePercent.toFixed(1)}% GST). Use \`calculate_price_with_tax\` whenever computing multi-item totals, discounts, or final GST-inclusive prices.`,
    "5. QUOTATION & APPROVAL WORKFLOW: Before calling `generate_quotation`, you MUST ask for and obtain the customer's **name** and **phone number**. Once you have both plus the confirmed `item_id`s, call `generate_quotation`. Inform the customer that their formatted Quotation Document is now displayed on screen and that payment will unlock as soon as the store owner approves the order.",
    "6. SEARCH SCOPE: Preserve the requested category, product specifications, and budget when searching. Never include unrelated categories. For similar-product requests, stay within the most recently requested category; ask the customer to clarify if it is unknown. A budget-only request should search all categories.",
  ].join("\n");
}

const searchDatasetDecl: FunctionDeclaration = {
  name: "search_dataset",
  description:
    "Search the uploaded store inventory and return matching products with public pre-GST selling prices.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      category: {
        type: Type.STRING,
        description:
          "Optional product category filter (e.g. Laptop, Desktop, SSD, RAM, GPU).",
      },
      max_budget: {
        type: Type.NUMBER,
        description: "Optional maximum pre-GST selling price per item in INR.",
      },
      keyword: {
        type: Type.STRING,
        description:
          "Optional keyword to match across item_id, category, model_name, or specs.",
      },
    },
  },
};

const calculatePriceWithTaxDecl: FunctionDeclaration = {
  name: "calculate_price_with_tax",
  description:
    "Calculate subtotal (before GST), extra discount, live GST amount, and grand total (incl. GST) for selected item_ids.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      item_ids: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description:
          "List of item_id strings from the uploaded catalog (repeat an item_id for multiple units).",
      },
      extra_discount_percent: {
        type: Type.NUMBER,
        description:
          "Optional extra discount percentage (0 to 100) applied before GST.",
      },
    },
    required: ["item_ids"],
  },
};

const generateQuotationDecl: FunctionDeclaration = {
  name: "generate_quotation",
  description:
    "Generate an official quotation document, log it to quotes_log.csv with Pending Approval status, and display it directly in the Customer Quotation panel. Only call after obtaining customer_name and customer_phone.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      customer_name: {
        type: Type.STRING,
        description: "Customer's full name.",
      },
      customer_phone: {
        type: Type.STRING,
        description: "Customer's phone number.",
      },
      item_ids: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "List of item_id strings from the uploaded catalog.",
      },
      extra_discount_percent: {
        type: Type.NUMBER,
        description:
          "Optional extra discount percentage (0 to 100) before GST.",
      },
    },
    required: ["customer_name", "customer_phone", "item_ids"],
  },
};

function requireAdmin(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): void {
  const token = String(req.header("x-admin-token") ?? "").trim();
  if (!token || !activeAdminTokens.has(token)) {
    res.status(401).json({ error: "Admin authentication required." });
    return;
  }
  next();
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
  });

  // Public Store Status (NO buy_price, margin_percent, or defaultMarginPercent)
  app.get("/api/store/public", (_req, res) => {
    const catalogItems = getAllPublicCatalogItems(inventoryRecords, storeConfig);
    res.json({
      storeName: storeConfig.storeName,
      storeLocationGstin: storeConfig.storeLocationGstin,
      gstRatePercent: storeConfig.gstRatePercent,
      quoteValidityDays: storeConfig.quoteValidityDays,
      onDemandAdvancePercent: storeConfig.onDemandAdvancePercent,
      hasDataset: inventoryRecords.length > 0,
      itemCount: inventoryRecords.length,
      catalogItems,
      latestQuote,
    });
  });

  // View formatted HTML quotation document (no .md)
  app.get("/api/quotes/:quoteId/document", (req, res) => {
    const rawId = String(req.params.quoteId ?? "");
    const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, "");
    if (!safeId || safeId !== rawId) {
      res.status(400).json({ error: "Invalid quote ID." });
      return;
    }
    const targetPath = path.join(QUOTES_DIR, `${safeId}.html`);
    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: "Quotation document not found." });
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(fs.readFileSync(targetPath, "utf-8"));
  });

  // Customer Payment Endpoint — strictly requires Vendor Approval first
  app.post("/api/quotes/:quoteId/pay", (req, res) => {
    const rawId = String(req.params.quoteId ?? "");
    const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, "");
    if (!safeId || safeId !== rawId) {
      res.status(400).json({ error: "Invalid quote ID." });
      return;
    }

    const doc = quotesById.get(safeId);
    if (!doc) {
      res.status(404).json({ error: "Quotation not found." });
      return;
    }

    if (!canProceedToPayment(doc.status)) {
      res.status(403).json({
        error:
          doc.status === "Paid"
            ? "This order has already been paid."
            : doc.status === "Rejected"
              ? "This order was declined by the vendor."
              : "Vendor approval is required before proceeding with payment.",
      });
      return;
    }

    const paymentMethod = String(req.body?.paymentMethod ?? "").trim();
    if (!paymentMethod) {
      res.status(400).json({ error: "Please select a payment method." });
      return;
    }

    const stamp = nowFormatted();
    const paymentRef = `PAY-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    doc.status = "Paid";
    doc.paymentMethod = paymentMethod;
    doc.paymentRef = paymentRef;
    doc.paidAt = stamp.fullStr;

    writeQuoteHtmlDocument(doc);
    updateQuoteLogStatus(safeId, {
      status: "Paid",
      payment_ref: paymentRef,
      paid_at: stamp.fullStr,
    });

    if (latestQuote?.quoteId === safeId) {
      latestQuote = { ...doc };
    }

    res.json({ quote: doc });
  });

  // Customer AI Advisor Chat endpoint
  app.post("/api/chat", async (req, res) => {
    const message = String(req.body?.message ?? "").trim();
    const history: ChatTurnMessage[] = Array.isArray(req.body?.history)
      ? req.body.history
      : [];

    if (!message) {
      res.status(400).json({ error: "Message is required." });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          "GEMINI_API_KEY is not configured in server secrets. Please set GEMINI_API_KEY to enable the AI Sales Advisor.",
      });
      return;
    }

    const rawHistory = history.filter(
      (m) => m && typeof m.content === "string" && m.content.trim()
    );
    const similarProductRequest =
      /\b(?:similar|alternatives?|like this|same type|more options|other models|compare top options)\b/i.test(
        message
      );
    const previousUserMessage = [...rawHistory]
      .reverse()
      .find((m) => m.role === "user")?.content;
    const currentConstraints = inferSearchConstraints(message, inventoryRecords);
    const previousConstraints =
      similarProductRequest && previousUserMessage
        ? inferSearchConstraints(previousUserMessage, inventoryRecords)
        : {};
    const searchConstraints = {
      category:
        currentConstraints.category ?? previousConstraints.category,
      keyword: similarProductRequest ? undefined : currentConstraints.keyword,
      maxBudget:
        currentConstraints.maxBudget ?? previousConstraints.maxBudget,
    };
    const contents: Content[] = [];
    for (const m of rawHistory) {
      const role = m.role === "assistant" ? "model" : "user";
      const last = contents[contents.length - 1];
      if (last && last.role === role && Array.isArray(last.parts)) {
        last.parts.push({ text: m.content });
      } else {
        contents.push({ role, parts: [{ text: m.content }] });
      }
    }
    const lastContent = contents[contents.length - 1];
    if (lastContent && lastContent.role === "user" && Array.isArray(lastContent.parts)) {
      lastContent.parts.push({ text: message });
    } else {
      contents.push({ role: "user", parts: [{ text: message }] });
    }

    const matchedMap = new Map<string, PublicInventoryItem>();

    async function callModelWithRetry(chatContents: Content[]) {
      const models = ["gemini-3.1-flash-lite", MODEL_NAME];
      let lastErr: unknown;
      for (const model of models) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            return await ai!.models.generateContent({
              model,
              contents: chatContents,
              config: {
                systemInstruction: buildSystemInstruction(),
                thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
                tools: [
                  {
                    functionDeclarations: [
                      searchDatasetDecl,
                      calculatePriceWithTaxDecl,
                      generateQuotationDecl,
                    ],
                  },
                ],
              },
            });
          } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            const isTransient =
              msg.includes("503") ||
              msg.includes("UNAVAILABLE") ||
              msg.includes("429") ||
              msg.includes("RESOURCE_EXHAUSTED");
            if (!isTransient) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          }
        }
      }
      throw lastErr;
    }

    try {
      let response = await callModelWithRetry(contents);

      let turns = 0;
      while (
        response.functionCalls &&
        response.functionCalls.length > 0 &&
        turns < 8
      ) {
        turns++;
        const modelContent = response.candidates?.[0]?.content;
        if (modelContent) {
          contents.push(modelContent);
        }

        const fnParts: Part[] = [];
        for (const call of response.functionCalls) {
          const fnName = call.name ?? "";
          const args = (call.args ?? {}) as Record<string, unknown>;
          let output: unknown;

          if (fnName === "search_dataset") {
            const hasRequestedFilters =
              searchConstraints.category !== undefined ||
              searchConstraints.keyword !== undefined ||
              searchConstraints.maxBudget !== undefined;
            const searchResult = searchDataset(inventoryRecords, storeConfig, {
              category: hasRequestedFilters
                ? searchConstraints.category
                : typeof args.category === "string"
                  ? args.category
                  : undefined,
              max_budget: hasRequestedFilters
                ? searchConstraints.maxBudget
                : args.max_budget !== undefined
                  ? Number(args.max_budget)
                  : undefined,
              keyword: hasRequestedFilters
                ? searchConstraints.keyword
                : typeof args.keyword === "string"
                  ? args.keyword
                  : undefined,
            });
            for (const item of searchResult.items) {
              if (!matchedMap.has(item.item_id)) {
                matchedMap.set(item.item_id, item);
              }
            }
            output = searchResult;
          } else if (fnName === "calculate_price_with_tax") {
            output = calculatePriceWithTax(inventoryRecords, storeConfig, {
              item_ids: Array.isArray(args.item_ids)
                ? args.item_ids.map((x) => String(x))
                : [],
              extra_discount_percent:
                args.extra_discount_percent !== undefined
                  ? Number(args.extra_discount_percent)
                  : 0,
            });
          } else if (fnName === "generate_quotation") {
            output = executeGenerateQuotation({
              customer_name:
                typeof args.customer_name === "string"
                  ? args.customer_name
                  : "",
              customer_phone:
                typeof args.customer_phone === "string"
                  ? args.customer_phone
                  : "",
              item_ids: Array.isArray(args.item_ids)
                ? args.item_ids.map((x) => String(x))
                : [],
              extra_discount_percent:
                args.extra_discount_percent !== undefined
                  ? Number(args.extra_discount_percent)
                  : 0,
            });
          } else {
            output = { error: `Unknown tool: ${fnName}` };
          }

          fnParts.push({
            functionResponse: {
              id: call.id,
              name: fnName,
              response: { output },
            },
          });
        }

        contents.push({ role: "user", parts: fnParts });
        response = await callModelWithRetry(contents);
      }

      const replyText =
        response.text?.trim() ||
        "I processed your request. Please let me know how else I can assist.";

      const matchedCategories = new Set(
        Array.from(matchedMap.values()).map((item) => item.category)
      );
      const expansionCategory =
        searchConstraints.category ??
        (matchedCategories.size === 1
          ? Array.from(matchedCategories)[0]
          : undefined);
      const matchedOptions = findSameSpecificationMatches(
        inventoryRecords,
        storeConfig,
        {
          queryText: message,
          seedItems: Array.from(matchedMap.values()),
          category: expansionCategory,
          keyword: similarProductRequest ? null : searchConstraints.keyword,
          maxBudget: searchConstraints.maxBudget,
        }
      );

      let suggestedActions: string[] = [];
      if (inventoryRecords.length > 0) {
        if (matchedOptions.length > 0) {
          suggestedActions = [
            `Calculate GST total for ${matchedOptions[0].item_id}`,
            `Generate official quotation for ${matchedOptions[0].model_name}`,
            "Compare top options side by side",
            "Show compatible SSD & RAM upgrades",
          ];
        } else {
          suggestedActions = [
            "Show available laptops in catalog",
            "Show custom PC components",
            "Show SSD & RAM upgrade options",
          ];
        }
      }

      res.json({
        reply: replyText,
        latestQuote,
        matchedOptions,
        suggestedActions,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      res.status(502).json({ error: `Gemini API error: ${errMsg}` });
    }
  });

  // Admin Authentication
  app.post("/api/admin/unlock", (req, res) => {
    const pin = String(req.body?.pin ?? "").trim();
    if (pin !== ADMIN_PIN) {
      res
        .status(401)
        .json({ unlocked: false, error: "Invalid PIN. Please try again." });
      return;
    }
    const token = crypto.randomBytes(24).toString("hex");
    activeAdminTokens.add(token);
    res.json({ unlocked: true, token });
  });

  app.post("/api/admin/lock", (req, res) => {
    const token = String(req.header("x-admin-token") ?? "").trim();
    if (token) activeAdminTokens.delete(token);
    res.json({ unlocked: false });
  });

  // Admin State (protected)
  app.get("/api/admin/state", requireAdmin, (_req, res) => {
    res.json({
      config: storeConfig,
      inventory: toAdminInventoryItems(
        inventoryRecords,
        storeConfig.defaultMarginPercent
      ),
      quotes: readQuotesLog(),
    });
  });

  // Update Store Configuration (protected)
  app.put("/api/admin/config", requireAdmin, (req, res) => {
    const body = req.body ?? {};
    storeConfig = {
      storeName: String(body.storeName ?? "").trim(),
      storeLocationGstin: String(body.storeLocationGstin ?? "").trim(),
      defaultMarginPercent: Math.max(
        0,
        Number(body.defaultMarginPercent ?? 10) || 0
      ),
      gstRatePercent: Math.max(0, Number(body.gstRatePercent ?? 18) || 0),
      quoteValidityDays: Math.max(
        1,
        Math.floor(Number(body.quoteValidityDays ?? 3) || 1)
      ),
      onDemandAdvancePercent: Math.min(
        100,
        Math.max(0, Number(body.onDemandAdvancePercent ?? 20) || 0)
      ),
    };

    res.json({
      config: storeConfig,
      inventory: toAdminInventoryItems(
        inventoryRecords,
        storeConfig.defaultMarginPercent
      ),
    });
  });

  // Upload Inventory Dataset .csv or .xlsx (protected)
  app.post(
    "/api/admin/upload",
    requireAdmin,
    upload.single("file"),
    (req, res) => {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "No dataset file uploaded." });
        return;
      }

      const ext = path.extname(file.originalname).toLowerCase();
      if (![".csv", ".xlsx", ".xls"].includes(ext)) {
        res.status(400).json({
          error: `Unsupported file extension '${ext}'. Upload a .csv or .xlsx file.`,
        });
        return;
      }

      try {
        const workbook = XLSX.read(file.buffer, { type: "buffer" });
        const firstSheetName = workbook.SheetNames[0];
        if (!firstSheetName) {
          res
            .status(400)
            .json({ error: "Uploaded spreadsheet contains no sheets." });
          return;
        }
        const worksheet = workbook.Sheets[firstSheetName];
        const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
          worksheet,
          {
            defval: "",
          }
        );

        const parsed = parseRawInventoryRows(rawRows);
        if (parsed.error) {
          res.status(400).json({ error: parsed.error });
          return;
        }

        inventoryRecords = parsed.records;
        res.json({
          message: `Loaded ${inventoryRecords.length} item(s) from ${file.originalname}.`,
          inventory: toAdminInventoryItems(
            inventoryRecords,
            storeConfig.defaultMarginPercent
          ),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: `Failed to parse dataset: ${msg}` });
      }
    }
  );

  // Download 1-row CSV header template
  app.get("/api/admin/template", (_req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="inventory_template.csv"'
    );
    res.send(
      "item_id,category,model_name,specs,buy_price,margin_percent,stock_status\n"
    );
  });

  // Refresh Quotes Log (protected)
  app.get("/api/admin/quotes", requireAdmin, (_req, res) => {
    res.json({ quotes: readQuotesLog() });
  });

  // Vendor Approves Order (protected)
  app.post("/api/admin/quotes/:quoteId/approve", requireAdmin, (req, res) => {
    const rawId = String(req.params.quoteId ?? "");
    const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, "");
    if (!safeId || safeId !== rawId) {
      res.status(400).json({ error: "Invalid quote ID." });
      return;
    }

    const stamp = nowFormatted();
    const doc = quotesById.get(safeId);
    if (doc) {
      if (doc.status === "Paid") {
        res.status(400).json({ error: "Order is already paid." });
        return;
      }
      doc.status = "Approved";
      doc.approvedAt = stamp.fullStr;
      writeQuoteHtmlDocument(doc);
      if (latestQuote?.quoteId === safeId) {
        latestQuote = { ...doc };
      }
    }

    const updated = updateQuoteLogStatus(safeId, {
      status: "Approved",
      approved_at: stamp.fullStr,
    });
    if (!updated && !doc) {
      res.status(404).json({ error: "Quote not found." });
      return;
    }

    res.json({ quotes: readQuotesLog(), latestQuote });
  });

  // Vendor Declines Order (protected)
  app.post("/api/admin/quotes/:quoteId/reject", requireAdmin, (req, res) => {
    const rawId = String(req.params.quoteId ?? "");
    const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, "");
    if (!safeId || safeId !== rawId) {
      res.status(400).json({ error: "Invalid quote ID." });
      return;
    }

    const doc = quotesById.get(safeId);
    if (doc) {
      if (doc.status === "Paid") {
        res.status(400).json({ error: "Cannot decline a paid order." });
        return;
      }
      doc.status = "Rejected";
      writeQuoteHtmlDocument(doc);
      if (latestQuote?.quoteId === safeId) {
        latestQuote = { ...doc };
      }
    }

    const updated = updateQuoteLogStatus(safeId, { status: "Rejected" });
    if (!updated && !doc) {
      res.status(404).json({ error: "Quote not found." });
      return;
    }

    res.json({ quotes: readQuotesLog(), latestQuote });
  });

  // Vite middleware in dev; static dist in production
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Retail Quote AI server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
