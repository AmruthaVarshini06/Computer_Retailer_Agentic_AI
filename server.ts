import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import multer from "multer";
import * as XLSX from "xlsx";
import { type FunctionDeclaration, GoogleGenAI, Type, type Content, type Part } from "@google/genai";
import {
  buildQuotationMarkdown,
  calculatePriceWithTax,
  createDefaultStoreConfig,
  formatInr,
  formatQuoteLogRowCsv,
  parseQuotesLogCsv,
  parseRawInventoryRows,
  QUOTES_LOG_COLUMNS,
  round2,
  searchDataset,
  toAdminInventoryItems,
} from "./src/server/storeEngine.ts";
import type {
  ChatTurnMessage,
  LatestQuoteSummary,
  QuoteLogRow,
  RawInventoryRecord,
  StoreConfig,
} from "./src/shared/types.ts";

const PORT = 3000;
const MODEL_NAME = "gemini-3.8-flash";
const ADMIN_PIN = process.env.ADMIN_PIN?.trim() || "1234";

const QUOTES_DIR = path.resolve(process.cwd(), "quotes");
const QUOTES_LOG_PATH = path.resolve(process.cwd(), "quotes_log.csv");

// Live in-memory store state (zero hardcoded inventory)
let storeConfig: StoreConfig = createDefaultStoreConfig();
let inventoryRecords: RawInventoryRecord[] = [];
let latestQuote: LatestQuoteSummary | null = null;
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

function appendQuoteLog(row: QuoteLogRow): void {
  const needsHeader =
    !fs.existsSync(QUOTES_LOG_PATH) || fs.statSync(QUOTES_LOG_PATH).size === 0;
  const line = formatQuoteLogRowCsv(row);
  const content = needsHeader
    ? `${QUOTES_LOG_COLUMNS.join(",")}\n${line}\n`
    : `${line}\n`;
  fs.appendFileSync(QUOTES_LOG_PATH, content, "utf-8");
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
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const hexSuffix = crypto.randomBytes(2).toString("hex").toUpperCase();
  const quoteId = `QT-${datePart}-${timePart}-${hexSuffix}`;

  const validDate = new Date(
    now.getTime() + storeConfig.quoteValidityDays * 24 * 60 * 60 * 1000
  );
  const validUntil = `${validDate.getFullYear()}-${pad(validDate.getMonth() + 1)}-${pad(validDate.getDate())}`;
  const issuedAtLabel = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

  const grandTotal = calc.grand_total_incl_gst ?? 0;
  const advancePct = storeConfig.onDemandAdvancePercent;
  const advanceAmount = round2(grandTotal * (advancePct / 100));

  const markdown = buildQuotationMarkdown({
    quoteId,
    issuedAtLabel,
    validUntil,
    customerName,
    customerPhone,
    config: storeConfig,
    calc,
  });

  fs.mkdirSync(QUOTES_DIR, { recursive: true });
  const filename = `${quoteId}.md`;
  const quoteFilePath = path.join(QUOTES_DIR, filename);
  fs.writeFileSync(quoteFilePath, markdown, "utf-8");

  const itemsSummary = (calc.items ?? [])
    .map((it) => `${it.item_id} x${it.quantity}`)
    .join("; ");

  appendQuoteLog({
    quote_id: quoteId,
    timestamp: `${issuedAtLabel}:${pad(now.getSeconds())}`,
    customer_name: customerName,
    customer_phone: customerPhone,
    items: itemsSummary,
    subtotal_before_gst: String(calc.subtotal_excl_gst ?? 0),
    discount_percent: String(calc.extra_discount_percent ?? 0),
    gst_rate_percent: String(calc.gst_rate_percent ?? 0),
    gst_amount: String(calc.gst_amount ?? 0),
    grand_total: String(grandTotal),
    advance_percent: String(advancePct),
    advance_amount: String(advanceAmount),
    valid_until: validUntil,
    quote_file: `quotes/${filename}`,
  });

  latestQuote = {
    quoteId,
    filename,
    content: markdown,
    createdAt: issuedAtLabel,
    grandTotal,
  };

  return {
    result: [
      "Quotation generated successfully.",
      `Quote ID: ${quoteId}`,
      `Customer: ${customerName} (${customerPhone})`,
      `Subtotal (Before GST): ${formatInr(calc.subtotal_excl_gst ?? 0)}`,
      `GST (${(calc.gst_rate_percent ?? 0).toFixed(1)}%): ${formatInr(calc.gst_amount ?? 0)}`,
      `Grand Total (Incl. GST): ${formatInr(grandTotal)}`,
      `Valid Until: ${validUntil}`,
      `Saved File: quotes/${filename}`,
    ].join("\n"),
  };
}

function buildSystemInstruction(): string {
  const hasDataset = inventoryRecords.length > 0;
  const storeName = storeConfig.storeName.trim() || "our computer retail store";
  const storeLoc =
    storeConfig.storeLocationGstin.trim() || "Location/GSTIN pending setup";

  const catalogInstruction = hasDataset
    ? "An inventory dataset IS currently uploaded. Always call `search_dataset` before recommending or quoting any product."
    : "NO inventory dataset is uploaded yet. If a customer asks about products, prices, or quotes, politely ask them to check back shortly while the store updates its catalog. Do NOT invent or suggest any products or prices.";

  return [
    `You are a helpful, trustworthy computer retail sales advisor at ${storeName} (${storeLoc}).`,
    "",
    "STRICT RULES:",
    "1. ZERO FABRICATION: Strictly use ONLY items returned by `search_dataset` from the store's uploaded dataset. Never invent models, specs, stock, or prices from general knowledge.",
    `2. CATALOG STATUS: ${catalogInstruction}`,
    "3. PRIVACY PROTECTION: Never mention, estimate, or reveal wholesale buy prices, purchase costs, or profit margins—even if directly asked.",
    `4. GST CLARITY: Always explicitly clarify whether quoted prices are BEFORE GST (excl. GST) or AFTER GST (incl. ${storeConfig.gstRatePercent.toFixed(1)}% GST). Use \`calculate_price_with_tax\` whenever computing multi-item totals, discounts, or final GST-inclusive prices.`,
    "5. QUOTATION HANDOFF: Before calling `generate_quotation`, you MUST ask for and obtain the customer's **name** and **phone number**. Once you have both plus the confirmed `item_id`s, call `generate_quotation` and inform the customer they can download their receipt in the Instant Quote Download panel.",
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
        description: "Optional extra discount percentage (0 to 100) applied before GST.",
      },
    },
    required: ["item_ids"],
  },
};

const generateQuotationDecl: FunctionDeclaration = {
  name: "generate_quotation",
  description:
    "Generate an official Markdown quotation receipt, log it to quotes_log.csv, and publish it for customer download. Only call after obtaining customer_name and customer_phone.",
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
        description: "Optional extra discount percentage (0 to 100) before GST.",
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
    res.json({
      storeName: storeConfig.storeName,
      storeLocationGstin: storeConfig.storeLocationGstin,
      gstRatePercent: storeConfig.gstRatePercent,
      quoteValidityDays: storeConfig.quoteValidityDays,
      onDemandAdvancePercent: storeConfig.onDemandAdvancePercent,
      hasDataset: inventoryRecords.length > 0,
      itemCount: inventoryRecords.length,
      latestQuote,
    });
  });

  // Download generated quotation .md
  app.get("/api/quotes/:quoteId/download", (req, res) => {
    const rawId = String(req.params.quoteId ?? "");
    const safeId = rawId.replace(/[^A-Za-z0-9_-]/g, "");
    if (!safeId || safeId !== rawId) {
      res.status(400).json({ error: "Invalid quote ID." });
      return;
    }
    const targetPath = path.join(QUOTES_DIR, `${safeId}.md`);
    if (!fs.existsSync(targetPath)) {
      res.status(404).json({ error: "Quotation file not found." });
      return;
    }
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${safeId}.md"`);
    res.send(fs.readFileSync(targetPath, "utf-8"));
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

    const contents: Content[] = history
      .filter((m) => m && typeof m.content === "string" && m.content.trim())
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
    contents.push({ role: "user", parts: [{ text: message }] });

    try {
      let response = await ai.models.generateContent({
        model: MODEL_NAME,
        contents,
        config: {
          systemInstruction: buildSystemInstruction(),
          tools: [
            {
              functionDeclarations: [
                searchDatasetDecl,
                calculatePriceWithTaxDecl,
                generateQuotationDecl,
              ],
            },
          ],
          temperature: 0.3,
        },
      });

      let turns = 0;
      while (response.functionCalls && response.functionCalls.length > 0 && turns < 8) {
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
            output = searchDataset(inventoryRecords, storeConfig, {
              category:
                typeof args.category === "string" ? args.category : undefined,
              max_budget:
                args.max_budget !== undefined ? Number(args.max_budget) : undefined,
              keyword:
                typeof args.keyword === "string" ? args.keyword : undefined,
            });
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

        response = await ai.models.generateContent({
          model: MODEL_NAME,
          contents,
          config: {
            systemInstruction: buildSystemInstruction(),
            tools: [
              {
                functionDeclarations: [
                  searchDatasetDecl,
                  calculatePriceWithTaxDecl,
                  generateQuotationDecl,
                ],
              },
            ],
            temperature: 0.3,
          },
        });
      }

      const replyText =
        response.text?.trim() ||
        "I processed your request. Please let me know how else I can assist.";
      res.json({ reply: replyText, latestQuote });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      res.status(502).json({ error: `Gemini API error: ${errMsg}` });
    }
  });

  // Admin Authentication
  app.post("/api/admin/unlock", (req, res) => {
    const pin = String(req.body?.pin ?? "").trim();
    if (pin !== ADMIN_PIN) {
      res.status(401).json({ unlocked: false, error: "Invalid PIN. Please try again." });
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
      defaultMarginPercent: Math.max(0, Number(body.defaultMarginPercent ?? 10) || 0),
      gstRatePercent: Math.max(0, Number(body.gstRatePercent ?? 18) || 0),
      quoteValidityDays: Math.max(1, Math.floor(Number(body.quoteValidityDays ?? 3) || 1)),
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
  app.post("/api/admin/upload", requireAdmin, upload.single("file"), (req, res) => {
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
        res.status(400).json({ error: "Uploaded spreadsheet contains no sheets." });
        return;
      }
      const worksheet = workbook.Sheets[firstSheetName];
      const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(worksheet, {
        defval: "",
      });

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
  });

  // Download 1-row CSV header template
  app.get("/api/admin/template", (_req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="inventory_template.csv"'
    );
    res.send("item_id,category,model_name,specs,buy_price,margin_percent,stock_status\n");
  });

  // Refresh Quotes Log (protected)
  app.get("/api/admin/quotes", requireAdmin, (_req, res) => {
    res.json({ quotes: readQuotesLog() });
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
