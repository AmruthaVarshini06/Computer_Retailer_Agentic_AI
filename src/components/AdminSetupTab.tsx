import React, { useState } from "react";
import { Download, Lock, RefreshCw, Unlock, Upload } from "lucide-react";
import type {
  AdminInventoryItem,
  QuoteLogRow,
  StoreConfig,
} from "../shared/types.ts";

interface AdminSetupTabProps {
  onStoreUpdated: () => Promise<void>;
}

export function AdminSetupTab({ onStoreUpdated }: AdminSetupTabProps) {
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const [config, setConfig] = useState<StoreConfig>({
    storeName: "",
    storeLocationGstin: "",
    defaultMarginPercent: 10,
    gstRatePercent: 18,
    quoteValidityDays: 3,
    onDemandAdvancePercent: 20,
  });
  const [inventory, setInventory] = useState<AdminInventoryItem[]>([]);
  const [quotes, setQuotes] = useState<QuoteLogRow[]>([]);

  const [savingConfig, setSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<string | null>(null);

  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadFeedback, setUploadFeedback] = useState<{
    type: "ok" | "err";
    text: string;
  } | null>(null);

  const [refreshingQuotes, setRefreshingQuotes] = useState(false);

  async function fetchAdminState(token: string) {
    const res = await fetch("/api/admin/state", {
      headers: { "x-admin-token": token },
    });
    if (!res.ok) {
      throw new Error("Session expired. Please unlock again.");
    }
    const data = await res.json();
    setConfig(data.config);
    setInventory(data.inventory ?? []);
    setQuotes(data.quotes ?? []);
  }

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!pinInput.trim() || unlocking) return;
    setPinError(null);
    setUnlocking(true);

    try {
      const res = await fetch("/api/admin/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin: pinInput }),
      });
      const data = await res.json();
      if (!res.ok || !data.unlocked) {
        throw new Error(data.error || "Invalid PIN.");
      }
      setAdminToken(data.token);
      setPinInput("");
      await fetchAdminState(data.token);
    } catch (err) {
      setPinError(err instanceof Error ? err.message : "Unlock failed.");
    } finally {
      setUnlocking(false);
    }
  }

  async function handleLock() {
    if (adminToken) {
      await fetch("/api/admin/lock", {
        method: "POST",
        headers: { "x-admin-token": adminToken },
      }).catch(() => undefined);
    }
    setAdminToken(null);
    setPinInput("");
    setPinError(null);
    setConfigFeedback(null);
    setUploadFeedback(null);
  }

  async function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    if (!adminToken || savingConfig) return;
    setSavingConfig(true);
    setConfigFeedback(null);

    try {
      const res = await fetch("/api/admin/config", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-admin-token": adminToken,
        },
        body: JSON.stringify(config),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to save settings.");
      }
      setConfig(data.config);
      setInventory(data.inventory ?? []);
      setConfigFeedback(
        `Saved settings for "${data.config.storeName || "Store"}" (Default Margin ${data.config.defaultMarginPercent}% · GST ${data.config.gstRatePercent}%).`
      );
      await onStoreUpdated();
    } catch (err) {
      setConfigFeedback(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleDatasetFileChange(
    e: React.ChangeEvent<HTMLInputElement>
  ) {
    const file = e.target.files?.[0];
    if (!file || !adminToken) return;

    setUploadingFile(true);
    setUploadFeedback(null);

    try {
      const formData = new FormData();
      formData.append("file", file);

      const res = await fetch("/api/admin/upload", {
        method: "POST",
        headers: { "x-admin-token": adminToken },
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Upload failed.");
      }
      setInventory(data.inventory ?? []);
      setUploadFeedback({
        type: "ok",
        text: data.message || `Uploaded ${file.name}.`,
      });
      await onStoreUpdated();
    } catch (err) {
      setUploadFeedback({
        type: "err",
        text: err instanceof Error ? err.message : "Upload failed.",
      });
    } finally {
      setUploadingFile(false);
      e.target.value = "";
    }
  }

  async function handleRefreshQuotes() {
    if (!adminToken || refreshingQuotes) return;
    setRefreshingQuotes(true);
    try {
      const res = await fetch("/api/admin/quotes", {
        headers: { "x-admin-token": adminToken },
      });
      if (res.ok) {
        const data = await res.json();
        setQuotes(data.quotes ?? []);
      }
    } finally {
      setRefreshingQuotes(false);
    }
  }

  if (!adminToken) {
    return (
      <section className="max-w-md mx-auto my-12 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            <span>PIN-Protected Owner Console</span>
          </div>
          <h1 className="text-xl font-bold text-slate-900">
            Store Owner Setup (Admin)
          </h1>
          <p className="text-sm text-slate-600">
            Enter your store owner PIN (default: <span className="font-mono font-medium">1234</span>) to configure store pricing, upload inventory, and view quote logs.
          </p>
        </div>

        <form onSubmit={handleUnlock} className="space-y-4">
          <div>
            <label
              htmlFor="admin-pin-input"
              className="block text-xs font-medium text-slate-700 mb-1.5"
            >
              Admin PIN
            </label>
            <input
              id="admin-pin-input"
              type="password"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder="Enter PIN"
              autoComplete="off"
              className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            />
          </div>

          {pinError && (
            <p role="alert" className="text-xs font-medium text-red-600">
              {pinError}
            </p>
          )}

          <button
            type="submit"
            disabled={unlocking || !pinInput.trim()}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 rounded-lg transition-colors cursor-pointer"
          >
            <Unlock className="w-4 h-4" aria-hidden="true" />
            <span>{unlocking ? "Verifying..." : "Unlock Admin Panel"}</span>
          </button>
        </form>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-white border border-slate-200 rounded-xl px-6 py-4">
        <div>
          <h1 className="text-lg font-bold text-slate-900">
            Store Owner Setup & Inventory Console
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Changes saved here take effect immediately on the Customer AI Advisor tab. Buy prices and margins remain hidden from customers.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleLock()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Lock Admin Panel</span>
        </button>
      </div>

      {/* Store Settings Form */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Store Identity & Tax Configuration
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Live parameters used for customer header display, margin fallback, GST computation, and quotation terms.
          </p>
        </div>

        <form onSubmit={handleSaveConfig} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="cfg-store-name"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                Store Name
              </label>
              <input
                id="cfg-store-name"
                type="text"
                value={config.storeName}
                onChange={(e) =>
                  setConfig({ ...config, storeName: e.target.value })
                }
                placeholder="e.g., Sri Sai Computer World"
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-store-location"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                Store Location / GSTIN
              </label>
              <input
                id="cfg-store-location"
                type="text"
                value={config.storeLocationGstin}
                onChange={(e) =>
                  setConfig({ ...config, storeLocationGstin: e.target.value })
                }
                placeholder="e.g., SP Road, Bengaluru · GSTIN 29ABCDE1234F1Z5"
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <label
                htmlFor="cfg-margin"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                Default Profit Margin %
              </label>
              <input
                id="cfg-margin"
                type="number"
                step="0.1"
                min="0"
                value={config.defaultMarginPercent}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    defaultMarginPercent: Number(e.target.value),
                  })
                }
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-gst"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                GST Rate %
              </label>
              <input
                id="cfg-gst"
                type="number"
                step="0.1"
                min="0"
                value={config.gstRatePercent}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    gstRatePercent: Number(e.target.value),
                  })
                }
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-validity"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                Quote Validity Days
              </label>
              <input
                id="cfg-validity"
                type="number"
                step="1"
                min="1"
                value={config.quoteValidityDays}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    quoteValidityDays: Number(e.target.value),
                  })
                }
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-advance"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                On-Demand Advance %
              </label>
              <input
                id="cfg-advance"
                type="number"
                step="0.5"
                min="0"
                max="100"
                value={config.onDemandAdvancePercent}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    onDemandAdvancePercent: Number(e.target.value),
                  })
                }
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            <button
              type="submit"
              disabled={savingConfig}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              {savingConfig ? "Saving..." : "Save Store Settings"}
            </button>
            {configFeedback && (
              <span className="text-xs font-medium text-emerald-700">
                {configFeedback}
              </span>
            )}
          </div>
        </form>
      </section>

      {/* Dataset Upload & Live Admin Preview */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Inventory Dataset Upload (.csv or .xlsx)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Required columns: <span className="font-mono">item_id, category, model_name, specs, buy_price, margin_percent, stock_status</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <a
              href="/api/admin/template"
              download="inventory_template.csv"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>CSV Header Template</span>
            </a>

            <label className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap">
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{uploadingFile ? "Uploading..." : "Upload Dataset"}</span>
              <input
                type="file"
                accept=".csv,.xlsx,.xls"
                onChange={(e) => void handleDatasetFileChange(e)}
                className="sr-only"
                disabled={uploadingFile}
              />
            </label>
          </div>
        </div>

        {uploadFeedback && (
          <div
            role="status"
            className={
              uploadFeedback.type === "ok"
                ? "text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3.5 py-2.5"
                : "text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg px-3.5 py-2.5"
            }
          >
            {uploadFeedback.text}
          </div>
        )}

        {inventory.length === 0 ? (
          <div className="border border-dashed border-slate-200 rounded-lg py-10 px-4 text-center space-y-1.5">
            <p className="text-sm font-medium text-slate-700">
              No inventory dataset uploaded yet
            </p>
            <p className="text-xs text-slate-500">
              Upload a .csv or .xlsx catalog file to activate the Customer AI Advisor. Zero hardcoded products exist in the system.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Item ID</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Category</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Model</th>
                  <th className="px-3 py-2.5 font-semibold">Specs</th>
                  <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Buy Price (Private)</th>
                  <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Margin % (Private)</th>
                  <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Selling Price (Excl. GST)</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Stock Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {inventory.map((item) => (
                  <tr key={item.item_id} className="hover:bg-slate-50/70">
                    <td className="px-3 py-2.5 font-mono font-medium text-slate-900 whitespace-nowrap">
                      {item.item_id}
                    </td>
                    <td className="px-3 py-2.5 text-slate-700 whitespace-nowrap">
                      {item.category}
                    </td>
                    <td className="px-3 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {item.model_name}
                    </td>
                    <td className="px-3 py-2.5 text-slate-600 max-w-xs truncate" title={item.specs}>
                      {item.specs}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      ₹{item.buy_price.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {item.effective_margin_percent.toFixed(1)}%
                      {item.margin_percent === null ? " (default)" : ""}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                      ₹{item.selling_price.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-2.5 text-slate-700 whitespace-nowrap">
                      {item.stock_status}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Quotes History Table */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Quotes History (quotes_log.csv)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              All official GST quotations issued by the AI Advisor
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleRefreshQuotes()}
            disabled={refreshingQuotes}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{refreshingQuotes ? "Refreshing..." : "Refresh"}</span>
          </button>
        </div>

        {quotes.length === 0 ? (
          <div className="border border-dashed border-slate-200 rounded-lg py-8 px-4 text-center text-xs text-slate-500">
            No customer quotations have been logged yet.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Quote ID</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Timestamp</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Customer</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Phone</th>
                  <th className="px-3 py-2.5 font-semibold">Items</th>
                  <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Grand Total (Incl. GST)</th>
                  <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Valid Until</th>
                  <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Receipt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {quotes.map((q) => (
                  <tr key={q.quote_id} className="hover:bg-slate-50/70">
                    <td className="px-3 py-2.5 font-mono font-medium text-slate-900 whitespace-nowrap">
                      {q.quote_id}
                    </td>
                    <td className="px-3 py-2.5 text-slate-600 tabular-nums whitespace-nowrap">
                      {q.timestamp}
                    </td>
                    <td className="px-3 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {q.customer_name}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-slate-700 whitespace-nowrap">
                      {q.customer_phone}
                    </td>
                    <td className="px-3 py-2.5 text-slate-700">
                      {q.items}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                      ₹{Number(q.grand_total || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </td>
                    <td className="px-3 py-2.5 tabular-nums text-slate-600 whitespace-nowrap">
                      {q.valid_until}
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <a
                        href={`/api/quotes/${encodeURIComponent(q.quote_id)}/download`}
                        download={`${q.quote_id}.md`}
                        className="text-blue-700 hover:underline font-medium"
                      >
                        Download .md
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
