import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QuotationDocumentData } from "../shared/types.ts";
import { RetailDatabase } from "./database.ts";

test("customer, vendor, and session records persist with owner protections", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "retail-auth-db-"));
  const database = new RetailDatabase(path.join(directory, "retail.sqlite"));

  try {
    const customerId = database.createCustomer(
      "Test Customer",
      "customer@example.test",
      "customer-password-hash"
    );
    assert.equal(
      database.getCustomerByEmail("CUSTOMER@example.test")?.id,
      customerId
    );

    const ownerId = database.createVendor(
      "storeowner",
      "owner-password-hash",
      true
    );
    const staffId = database.createVendor("staff1", "staff-password-hash");
    assert.equal(database.getVendorById(ownerId)?.is_owner, 1);
    assert.equal(database.getVendorById(staffId)?.is_owner, 0);
    assert.equal(database.deleteVendor(ownerId), false);
    assert.equal(database.deleteVendor(staffId), true);

    database.createAuthSession("test-session-hash", "customer", customerId, 1234);
    assert.deepEqual(database.getAuthSession("test-session-hash"), {
      token_hash: "test-session-hash",
      role: "customer",
      user_id: customerId,
      expires_at: 1234,
    });
    database.deleteAuthSession("test-session-hash");
    assert.equal(database.getAuthSession("test-session-hash"), undefined);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("customer PDFs stay pending until linked to a quote and can be removed afterward", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "retail-quote-pdf-db-"));
  const database = new RetailDatabase(path.join(directory, "retail.sqlite"));
  const document: QuotationDocumentData = {
    quoteId: "QT-20261203-120000-AB12",
    issuedAt: "2026-12-03 12:00:00",
    validUntil: "2026-12-06",
    validityDays: 3,
    storeName: "Test Store",
    storeLocationGstin: "",
    customerName: "Test Customer",
    customerPhone: "1234567890",
    items: [],
    subtotalExclGst: 0,
    extraDiscountPercent: 0,
    discountAmount: 0,
    taxableAmountExclGst: 0,
    gstRatePercent: 18,
    gstAmount: 0,
    grandTotalInclGst: 0,
    advancePercent: 0,
    advanceAmount: 0,
    hasOnDemand: false,
    status: "Pending Approval",
    approvedAt: null,
    paymentMethod: null,
    paymentRef: null,
    paidAt: null,
  };

  try {
    database.saveQuotePdf(
      "attachment-1",
      "customer:1",
      "attachment-1.pdf",
      "requirements.pdf",
      "2026-12-03T12:00:00.000Z"
    );
    database.setQuotePdfGeminiFileName("attachment-1", "files/gemini-file-1");
    database.saveQuote(document, "customer:1");
    database.attachPendingQuotePdfs("customer:1", document.quoteId);

    assert.equal(database.loadQuotes()[0]?.document.quoteId, document.quoteId);
    assert.deepEqual(database.getQuotePdfs(document.quoteId), [{
      attachment_id: "attachment-1",
      owner_session_id: "customer:1",
      quote_id: document.quoteId,
      file_name: "attachment-1.pdf",
      original_name: "requirements.pdf",
      gemini_file_name: "files/gemini-file-1",
      created_at: "2026-12-03T12:00:00.000Z",
    }]);

    database.deleteQuotePdf("attachment-1");
    assert.deepEqual(database.getQuotePdfs(document.quoteId), []);
  } finally {
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
