import React, { useEffect, useMemo, useState } from "react";
import {
  Download,
  Eye,
  EyeOff,
  Lock,
  RefreshCw,
  Search,
  Unlock,
  Upload,
} from "lucide-react";
import type {
  AdminInventoryItem,
  QuoteLogRow,
  StoreConfig,
} from "../shared/types.ts";

interface AdminSetupTabProps {
  onStoreUpdated: () => Promise<void>;
  isActive?: boolean;
}

const QUOTE_STATUS_FILTERS = [
  "All",
  "Pending Approval",
  "Approved",
  "Paid",
  "Rejected",
] as const;

export function AdminSetupTab({
  onStoreUpdated,
  isActive = true,
}: AdminSetupTabProps) {
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [pinInput, setPinInput] = useState("");
  const [showPin, setShowPin] = useState(false);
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
  const [inventorySearch, setInventorySearch] = useState("");
  const [quoteStatusFilter, setQuoteStatusFilter] =
    useState<(typeof QUOTE_STATUS_FILTERS)[number]>("All");

  const [savingConfig, setSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<string | null>(null);

  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadFeedback, setUploadFeedback] = useState<{
    type: "ok" | "err";
    text: string;
  } | null>(null);

  const [refreshingQuotes, setRefreshingQuotes] = useState(false);
  const [actionQuoteId, setActionQuoteId] = useState<string | null>(null);
  const [quoteActionMsg, setQuoteActionMsg] = useState<string | null>(null);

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

  useEffect(() => {
    if (!isActive || !adminToken) return;
    void fetch("/api/admin/quotes", {
      headers: { "x-admin-token": adminToken },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.quotes) setQuotes(data.quotes);
      })
      .catch(() => {});
  }, [isActive, adminToken]);

  const filteredInventory = useMemo(() => {
    const q = inventorySearch.trim().toLowerCase();
    if (!q) return inventory;
    return inventory.filter((item) =>
      `${item.item_id} ${item.category} ${item.model_name} ${item.specs} ${item.stock_status}`
        .toLowerCase()
        .includes(q)
    );
  }, [inventory, inventorySearch]);

  const filteredQuotes = useMemo(() => {
    if (quoteStatusFilter === "All") return quotes;
    return quotes.filter(
      (q) => (q.status || "Pending Approval") === quoteStatusFilter
    );
  }, [quotes, quoteStatusFilter]);

  const pendingQuoteCount = useMemo(
    () =>
      quotes.filter(
        (q) => (q.status || "Pending Approval") === "Pending Approval"
      ).length,
    [quotes]
  );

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

  async function handleQuoteDecision(
    quoteId: string,
    action: "approve" | "reject"
  ) {
    if (!adminToken || actionQuoteId) return;
    setActionQuoteId(quoteId);
    setQuoteActionMsg(null);
    try {
      const res = await fetch(
        `/api/admin/quotes/${encodeURIComponent(quoteId)}/${action}`,
        {
          method: "POST",
          headers: { "x-admin-token": adminToken },
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Action failed.");
      }
      setQuotes(data.quotes ?? []);
      setQuoteActionMsg(
        action === "approve"
          ? `Order ${quoteId} approved. Customer can now proceed to payment.`
          : `Order ${quoteId} declined.`
      );
      await onStoreUpdated();
    } catch (err) {
      setQuoteActionMsg(
        err instanceof Error ? err.message : "Unable to update order."
      );
    } finally {
      setActionQuoteId(null);
    }
  }

  if (!adminToken) {
    return (
      <section className="max-w-md mx-auto my-10 sm:my-14 bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs">
        <div className="bg-slate-900 text-white px-6 py-5 space-y-1.5">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-300">
            <Lock className="w-3.5 h-3.5 text-blue-400" aria-hidden="true" />
            <span>PIN-Protected Owner Console</span>
          </div>
          <h1 className="text-xl font-bold tracking-tight">
            Store Owner Setup (Admin)
          </h1>
        </div>

        <div className="p-6 space-y-5">
          <p className="text-sm text-slate-600 leading-relaxed">
            Enter your store owner PIN (default:{" "}
            <span className="font-mono font-semibold text-slate-900">1234</span>
            ) to configure margins, upload your product dataset, and approve customer orders.
          </p>

          <form onSubmit={handleUnlock} className="space-y-4">
            <div>
              <label
                htmlFor="admin-pin-input"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                Admin PIN
              </label>
              <div className="relative">
                <input
                  id="admin-pin-input"
                  type={showPin ? "text" : "password"}
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value)}
                  placeholder="Enter PIN"
                  autoComplete="off"
                  className="w-full bg-white border border-slate-300 rounded-lg pl-3.5 pr-10 py-2.5 text-sm text-slate-900 focus:border-blue-600"
                />
                <button
                  type="button"
                  onClick={() => setShowPin((v) => !v)}
                  aria-label={showPin ? "Hide PIN" : "Show PIN"}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  {showPin ? (
                    <EyeOff className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Eye className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {pinError && (
              <p role="alert" className="text-xs font-medium text-red-600">
                {pinError}
              </p>
            )}

            <button
              type="submit"
              disabled={unlocking || !pinInput.trim()}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 rounded-lg transition-colors cursor-pointer"
            >
              <Unlock className="w-4 h-4" aria-hidden="true" />
              <span>{unlocking ? "Verifying..." : "Unlock Admin Panel"}</span>
            </button>
          </form>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header Bar + 4-Column Live Metrics Strip */}
      <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs">
        <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200">
          <div>
            <h1 className="text-lg font-bold text-slate-900">
              Store Owner Setup & Inventory Console
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              Changes saved here update the Customer AI Advisor immediately. Buy prices and margins stay strictly private.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleLock()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Lock Admin Panel</span>
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 sm:divide-x divide-slate-200 bg-slate-50/60">
          <div className="px-6 py-3.5">
            <div className="text-xs text-slate-500">Uploaded SKUs</div>
            <div className="text-lg font-bold text-slate-900 font-mono tabular-nums mt-0.5">
              {inventory.length}
            </div>
          </div>
          <div className="px-6 py-3.5">
            <div className="text-xs text-slate-500">Default Margin</div>
            <div className="text-lg font-bold text-slate-900 font-mono tabular-nums mt-0.5">
              {config.defaultMarginPercent}%
            </div>
          </div>
          <div className="px-6 py-3.5">
            <div className="text-xs text-slate-500">GST Billing Rate</div>
            <div className="text-lg font-bold text-slate-900 font-mono tabular-nums mt-0.5">
              {config.gstRatePercent}%
            </div>
          </div>
          <div className="px-6 py-3.5">
            <div className="text-xs text-slate-500">Pending / Total Quotes</div>
            <div className="text-lg font-bold text-slate-900 font-mono tabular-nums mt-0.5">
              {pendingQuoteCount} / {quotes.length}
            </div>
          </div>
        </div>
      </section>

      {/* Store Settings Form */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5 shadow-xs">
        <div>
          <h2 className="text-base font-bold text-slate-900">
            Store Identity & Tax Configuration
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Live parameters used for customer banner display, margin fallback, GST computation, and quotation terms.
          </p>
        </div>

        <form onSubmit={handleSaveConfig} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label
                htmlFor="cfg-store-name"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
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
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-store-location"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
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
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 focus:border-blue-600"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <label
                htmlFor="cfg-margin"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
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
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-gst"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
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
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-validity"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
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
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="cfg-advance"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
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
                className="w-full bg-white border border-slate-300 rounded-lg px-3.5 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-600"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            <button
              type="submit"
              disabled={savingConfig}
              className="px-4 py-2 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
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
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5 shadow-xs">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Inventory Dataset Upload (.csv or .xlsx)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Required columns:{" "}
              <span className="font-mono">
                item_id, category, model_name, specs, buy_price, margin_percent
              </span>{" "}
              <span className="text-slate-400">(optional: stock_status)</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {inventory.length > 0 && (
              <div className="relative w-full sm:w-56">
                <Search
                  className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <label htmlFor="admin-inventory-search" className="sr-only">
                  Search inventory
                </label>
                <input
                  id="admin-inventory-search"
                  type="text"
                  value={inventorySearch}
                  onChange={(e) => setInventorySearch(e.target.value)}
                  placeholder="Search SKU or model..."
                  className="w-full bg-white border border-slate-300 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600"
                />
              </div>
            )}

            <a
              href="/api/admin/template"
              download="inventory_template.csv"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>CSV Header Template</span>
            </a>

            <label className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer whitespace-nowrap">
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
          <div className="border border-dashed border-slate-200 rounded-xl py-10 px-4 text-center space-y-1.5 bg-slate-50/50">
            <p className="text-sm font-semibold text-slate-700">
              No inventory dataset uploaded yet
            </p>
            <p className="text-xs text-slate-500">
              Upload a .csv or .xlsx catalog file to activate the Customer AI Advisor. Zero hardcoded products exist in the system.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Item ID
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Category
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Model
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold">Specs</th>
                  <th className="px-3.5 py-2.5 font-semibold text-right whitespace-nowrap bg-amber-50/70 text-amber-900">
                    Buy Price (Private)
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold text-right whitespace-nowrap bg-amber-50/70 text-amber-900">
                    Margin % (Private)
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold text-right whitespace-nowrap">
                    Selling Price (Excl. GST)
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Stock Status
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredInventory.map((item) => (
                  <tr key={item.item_id} className="hover:bg-slate-50/70">
                    <td className="px-3.5 py-2.5 font-mono font-medium text-slate-900 whitespace-nowrap">
                      {item.item_id}
                    </td>
                    <td className="px-3.5 py-2.5 text-slate-700 whitespace-nowrap">
                      {item.category}
                    </td>
                    <td className="px-3.5 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {item.model_name}
                    </td>
                    <td
                      className="px-3.5 py-2.5 text-slate-600 max-w-xs truncate"
                      title={item.specs}
                    >
                      {item.specs}
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap bg-amber-50/30">
                      ₹
                      {item.buy_price.toLocaleString("en-IN", {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap bg-amber-50/30">
                      {item.effective_margin_percent.toFixed(1)}%
                      {item.margin_percent === null ? " (default)" : ""}
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                      ₹
                      {item.selling_price.toLocaleString("en-IN", {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </td>
                    <td className="px-3.5 py-2.5 text-slate-700 whitespace-nowrap">
                      {item.stock_status}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Quotes & Order Approvals Table */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4 shadow-xs">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Quotes & Order Approvals (quotes_log.csv)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Approve customer quotations before payment is unlocked
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {quotes.length > 0 && (
              <div
                role="tablist"
                aria-label="Filter quotes by status"
                className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg"
              >
                {QUOTE_STATUS_FILTERS.map((st) => (
                  <button
                    key={st}
                    type="button"
                    role="tab"
                    aria-selected={quoteStatusFilter === st}
                    onClick={() => setQuoteStatusFilter(st)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      quoteStatusFilter === st
                        ? "bg-white text-slate-900 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleRefreshQuotes()}
              disabled={refreshingQuotes}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${refreshingQuotes ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>{refreshingQuotes ? "Refreshing..." : "Refresh"}</span>
            </button>
          </div>
        </div>

        {quoteActionMsg && (
          <div className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3.5 py-2">
            {quoteActionMsg}
          </div>
        )}

        {filteredQuotes.length === 0 ? (
          <div className="border border-dashed border-slate-200 rounded-xl py-8 px-4 text-center text-xs text-slate-500 bg-slate-50/50">
            {quotes.length === 0
              ? "No customer quotations have been logged yet."
              : `No quotations with status "${quoteStatusFilter}".`}
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Quote ID
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Customer
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Phone
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold">Items</th>
                  <th className="px-3.5 py-2.5 font-semibold text-right whitespace-nowrap">
                    Grand Total (Incl. GST)
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap">
                    Order Status
                  </th>
                  <th className="px-3.5 py-2.5 font-semibold text-right whitespace-nowrap">
                    Vendor Action & Document
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredQuotes.map((q) => {
                  const status = q.status || "Pending Approval";
                  const statusClass =
                    status === "Approved"
                      ? "text-emerald-700 font-semibold"
                      : status === "Paid"
                        ? "text-blue-700 font-semibold"
                        : status === "Rejected"
                          ? "text-red-700 font-semibold"
                          : "text-amber-700 font-semibold";
                  const isBusy = actionQuoteId === q.quote_id;

                  return (
                    <tr key={q.quote_id} className="hover:bg-slate-50/70">
                      <td className="px-3.5 py-2.5 font-mono font-medium text-slate-900 whitespace-nowrap">
                        {q.quote_id}
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                        {q.customer_name}
                      </td>
                      <td className="px-3.5 py-2.5 font-mono text-slate-700 whitespace-nowrap">
                        {q.customer_phone}
                      </td>
                      <td className="px-3.5 py-2.5 text-slate-700">
                        {q.items}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                        ₹
                        {Number(q.grand_total || 0).toLocaleString("en-IN", {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                      </td>
                      <td
                        className={`px-3.5 py-2.5 whitespace-nowrap ${statusClass}`}
                      >
                        {status}
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-2">
                          {status === "Pending Approval" && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleQuoteDecision(q.quote_id, "approve")
                                }
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 rounded-md transition-colors cursor-pointer"
                              >
                                {isBusy ? "Saving..." : "Approve Order"}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleQuoteDecision(q.quote_id, "reject")
                                }
                                className="px-2.5 py-1 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 disabled:opacity-50 rounded-md transition-colors cursor-pointer"
                              >
                                Decline
                              </button>
                            </>
                          )}
                          <a
                            href={`/api/quotes/${encodeURIComponent(q.quote_id)}/document`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-700 hover:underline font-medium"
                          >
                            View Document
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
