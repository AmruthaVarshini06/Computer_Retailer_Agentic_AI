import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  QuotationDocumentData,
  RawInventoryRecord,
  StoreConfig,
} from "../shared/types.ts";

export interface StoredQuote {
  document: QuotationDocumentData;
  ownerSessionId: string | null;
}

export interface StoredQuotePdf {
  attachment_id: string;
  owner_session_id: string;
  quote_id: string | null;
  file_name: string;
  original_name: string;
  gemini_file_name: string | null;
  created_at: string;
}

export interface StoredCustomer {
  id: number;
  name: string;
  email: string;
  password_hash: string;
}

export interface StoredVendor {
  id: number;
  username: string;
  password_hash: string;
  is_owner: number;
}

export interface StoredAuthSession {
  token_hash: string;
  role: "customer" | "vendor";
  user_id: number;
  expires_at: number;
}

export class RetailDatabase {
  private readonly db: Database.Database;

  constructor(databasePath = path.resolve(process.cwd(), "retail.db")) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new Database(databasePath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.initialize();
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS store_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        store_name TEXT NOT NULL,
        store_location_gstin TEXT NOT NULL,
        default_margin_percent REAL NOT NULL,
        gst_rate_percent REAL NOT NULL,
        quote_validity_days INTEGER NOT NULL,
        on_demand_advance_percent REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inventory (
        item_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        model_name TEXT NOT NULL,
        specs TEXT NOT NULL,
        buy_price REAL NOT NULL,
        margin_percent REAL,
        stock_status TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quotes (
        quote_id TEXT PRIMARY KEY,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        owner_session_id TEXT,
        document_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quote_pdfs (
        attachment_id TEXT PRIMARY KEY,
        owner_session_id TEXT NOT NULL,
        quote_id TEXT,
        file_name TEXT NOT NULL,
        original_name TEXT NOT NULL,
        gemini_file_name TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (quote_id) REFERENCES quotes(quote_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS quote_pdfs_owner_session_id
        ON quote_pdfs(owner_session_id);

      CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vendors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        is_owner INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('customer', 'vendor')),
        user_id INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  createCustomer(name: string, email: string, passwordHash: string): number {
    const result = this.db.prepare(`
      INSERT INTO customers (name, email, password_hash, created_at)
      VALUES (?, ?, ?, ?)
    `).run(name, email, passwordHash, new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  getCustomerByEmail(email: string): StoredCustomer | undefined {
    return this.db.prepare(`
      SELECT id, name, email, password_hash
      FROM customers WHERE email = ? COLLATE NOCASE
    `).get(email) as StoredCustomer | undefined;
  }

  getCustomerById(id: number): StoredCustomer | undefined {
    return this.db.prepare(`
      SELECT id, name, email, password_hash
      FROM customers WHERE id = ?
    `).get(id) as StoredCustomer | undefined;
  }

  createVendor(
    username: string,
    passwordHash: string,
    isOwner = false
  ): number {
    const result = this.db.prepare(`
      INSERT INTO vendors (username, password_hash, is_owner, created_at)
      VALUES (?, ?, ?, ?)
    `).run(username, passwordHash, isOwner ? 1 : 0, new Date().toISOString());
    return Number(result.lastInsertRowid);
  }

  getVendorByUsername(username: string): StoredVendor | undefined {
    return this.db.prepare(`
      SELECT id, username, password_hash, is_owner
      FROM vendors WHERE username = ? COLLATE NOCASE
    `).get(username) as StoredVendor | undefined;
  }

  getVendorById(id: number): StoredVendor | undefined {
    return this.db.prepare(`
      SELECT id, username, password_hash, is_owner
      FROM vendors WHERE id = ?
    `).get(id) as StoredVendor | undefined;
  }

  listVendors(): Array<Pick<StoredVendor, "id" | "username" | "is_owner">> {
    return this.db.prepare(`
      SELECT id, username, is_owner FROM vendors ORDER BY username COLLATE NOCASE
    `).all() as Array<Pick<StoredVendor, "id" | "username" | "is_owner">>;
  }

  deleteVendor(id: number): boolean {
    const result = this.db.prepare(`
      DELETE FROM vendors WHERE id = ? AND is_owner = 0
    `).run(id);
    return result.changes > 0;
  }

  createAuthSession(
    tokenHash: string,
    role: StoredAuthSession["role"],
    userId: number,
    expiresAt: number
  ): void {
    this.db.prepare(`
      INSERT INTO auth_sessions (token_hash, role, user_id, expires_at)
      VALUES (?, ?, ?, ?)
    `).run(tokenHash, role, userId, expiresAt);
  }

  getAuthSession(tokenHash: string): StoredAuthSession | undefined {
    return this.db.prepare(`
      SELECT token_hash, role, user_id, expires_at
      FROM auth_sessions WHERE token_hash = ?
    `).get(tokenHash) as StoredAuthSession | undefined;
  }

  deleteAuthSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
  }

  deleteVendorSessions(userId: number): void {
    this.db.prepare(`
      DELETE FROM auth_sessions WHERE role = 'vendor' AND user_id = ?
    `).run(userId);
  }

  deleteExpiredAuthSessions(now = Date.now()): void {
    this.db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now);
  }

  loadConfig(defaults: StoreConfig): StoreConfig {
    const row = this.db.prepare(`
      SELECT store_name, store_location_gstin, default_margin_percent,
             gst_rate_percent, quote_validity_days, on_demand_advance_percent
      FROM store_config WHERE id = 1
    `).get() as
      | {
          store_name: string;
          store_location_gstin: string;
          default_margin_percent: number;
          gst_rate_percent: number;
          quote_validity_days: number;
          on_demand_advance_percent: number;
        }
      | undefined;

    if (!row) return defaults;
    return {
      storeName: row.store_name,
      storeLocationGstin: row.store_location_gstin,
      defaultMarginPercent: row.default_margin_percent,
      gstRatePercent: row.gst_rate_percent,
      quoteValidityDays: row.quote_validity_days,
      onDemandAdvancePercent: row.on_demand_advance_percent,
    };
  }

  saveConfig(config: StoreConfig): void {
    this.db.prepare(`
      INSERT INTO store_config (
        id, store_name, store_location_gstin, default_margin_percent,
        gst_rate_percent, quote_validity_days, on_demand_advance_percent
      ) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        store_name = excluded.store_name,
        store_location_gstin = excluded.store_location_gstin,
        default_margin_percent = excluded.default_margin_percent,
        gst_rate_percent = excluded.gst_rate_percent,
        quote_validity_days = excluded.quote_validity_days,
        on_demand_advance_percent = excluded.on_demand_advance_percent
    `).run(
      config.storeName,
      config.storeLocationGstin,
      config.defaultMarginPercent,
      config.gstRatePercent,
      config.quoteValidityDays,
      config.onDemandAdvancePercent
    );
  }

  loadInventory(): RawInventoryRecord[] {
    const rows = this.db.prepare(`
      SELECT item_id, category, model_name, specs, buy_price,
             margin_percent, stock_status
      FROM inventory
      ORDER BY item_id
    `).all() as Array<{
      item_id: string;
      category: string;
      model_name: string;
      specs: string;
      buy_price: number;
      margin_percent: number | null;
      stock_status: string;
    }>;

    return rows.map((row) => ({
      item_id: row.item_id,
      category: row.category,
      model_name: row.model_name,
      specs: row.specs,
      buy_price: row.buy_price,
      margin_percent: row.margin_percent,
      stock_status: row.stock_status,
    }));
  }

  replaceInventory(records: RawInventoryRecord[]): void {
    const replace = this.db.transaction((items: RawInventoryRecord[]) => {
      this.db.prepare("DELETE FROM inventory").run();
      const insert = this.db.prepare(`
        INSERT INTO inventory (
          item_id, category, model_name, specs, buy_price,
          margin_percent, stock_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of items) {
        insert.run(
          item.item_id,
          item.category,
          item.model_name,
          item.specs,
          item.buy_price,
          item.margin_percent,
          item.stock_status
        );
      }
    });
    replace(records);
  }

  loadQuotes(): StoredQuote[] {
    const rows = this.db.prepare(`
      SELECT document_json, owner_session_id
      FROM quotes
      ORDER BY created_at ASC
    `).all() as Array<{ document_json: string; owner_session_id: string | null }>;

    return rows.flatMap((row) => {
      try {
        return [{
          document: JSON.parse(row.document_json) as QuotationDocumentData,
          ownerSessionId: row.owner_session_id,
        }];
      } catch {
        return [];
      }
    });
  }

  getLatestQuote(): StoredQuote | null {
    const row = this.db.prepare(`
      SELECT document_json, owner_session_id
      FROM quotes
      ORDER BY created_at DESC
      LIMIT 1
    `).get() as
      | { document_json: string; owner_session_id: string | null }
      | undefined;
    if (!row) return null;
    try {
      return {
        document: JSON.parse(row.document_json) as QuotationDocumentData,
        ownerSessionId: row.owner_session_id,
      };
    } catch {
      return null;
    }
  }

  saveQuote(doc: QuotationDocumentData, ownerSessionId: string): void {
    const timestamp = doc.issuedAt;
    this.db.prepare(`
      INSERT INTO quotes (
        quote_id, customer_name, customer_phone, owner_session_id,
        document_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(quote_id) DO UPDATE SET
        customer_name = excluded.customer_name,
        customer_phone = excluded.customer_phone,
        owner_session_id = excluded.owner_session_id,
        document_json = excluded.document_json,
        updated_at = excluded.updated_at
    `).run(
      doc.quoteId,
      doc.customerName,
      doc.customerPhone,
      ownerSessionId,
      JSON.stringify(doc),
      timestamp,
      timestamp
    );
  }

  saveQuotePdf(
    attachmentId: string,
    ownerSessionId: string,
    fileName: string,
    originalName: string,
    createdAt: string
  ): void {
    this.db.prepare(`
      INSERT INTO quote_pdfs (
        attachment_id, owner_session_id, file_name, original_name, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(attachmentId, ownerSessionId, fileName, originalName, createdAt);
  }

  setQuotePdfGeminiFileName(attachmentId: string, geminiFileName: string): void {
    this.db.prepare(`
      UPDATE quote_pdfs
      SET gemini_file_name = ?
      WHERE attachment_id = ?
    `).run(geminiFileName, attachmentId);
  }

  attachPendingQuotePdfs(ownerSessionId: string, quoteId: string): void {
    this.db.prepare(`
      UPDATE quote_pdfs
      SET quote_id = ?
      WHERE owner_session_id = ? AND quote_id IS NULL
    `).run(quoteId, ownerSessionId);
  }

  getQuotePdfs(quoteId: string): StoredQuotePdf[] {
    return this.db.prepare(`
      SELECT attachment_id, owner_session_id, quote_id, file_name,
             original_name, gemini_file_name, created_at
      FROM quote_pdfs
      WHERE quote_id = ?
      ORDER BY created_at ASC
    `).all(quoteId) as StoredQuotePdf[];
  }

  deleteQuotePdf(attachmentId: string): void {
    this.db.prepare(`
      DELETE FROM quote_pdfs WHERE attachment_id = ?
    `).run(attachmentId);
  }

  close(): void {
    this.db.close();
  }
}
