import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Cpu,
  FileText,
  MapPin,
  Search,
  Send,
  Store,
  X,
} from "lucide-react";
import type {
  ChatTurnMessage,
  PublicInventoryItem,
  PublicStoreStatus,
  QuotationDocumentData,
} from "../shared/types.ts";
import { MarkdownView } from "./MarkdownView.tsx";
import { QuotationDocumentView } from "./QuotationDocumentView.tsx";

const QUICK_PROMPTS = [
  "Best coding laptop under ₹50,000",
  "Custom office PC quote",
  "SSD & RAM upgrade options",
];

function getStockTextColor(status: string): string {
  const s = status.toLowerCase();
  if (s.includes("out")) return "text-red-700";
  if (s.includes("demand") || s.includes("order")) return "text-amber-700";
  return "text-emerald-700";
}

interface CustomerAdvisorTabProps {
  storeStatus: PublicStoreStatus;
  onQuoteUpdated: (shouldApply?: () => boolean) => Promise<void>;
  onQuotePaid: (updated: QuotationDocumentData) => void;
  onNewChat: () => void;
  onOpenAdmin: () => void;
}

export function CustomerAdvisorTab({
  storeStatus,
  onQuoteUpdated,
  onQuotePaid,
  onNewChat,
  onOpenAdmin,
}: CustomerAdvisorTabProps) {
  const [messages, setMessages] = useState<ChatTurnMessage[]>([]);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [activeSpecMatches, setActiveSpecMatches] = useState<
    PublicInventoryItem[] | null
  >(null);
  const [lastSpecQuery, setLastSpecQuery] = useState<string | null>(null);
  const [catalogFilter, setCatalogFilter] = useState("");
  const [activeCategory, setActiveCategory] = useState<string>("All");
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatSessionIdRef = useRef(0);

  useEffect(() => {
    if (messages.length === 0 && !sending) return;
    const container = chatScrollRef.current;
    if (container) {
      container.scrollTo({
        top: container.scrollHeight,
        behavior: "smooth",
      });
    }
  }, [messages, sending]);

  useEffect(() => {
    if (storeStatus.latestQuote?.status !== "Pending Approval") return;
    const timer = window.setInterval(() => {
      void onQuoteUpdated();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [storeStatus.latestQuote?.status, onQuoteUpdated]);

  function toggleSelectItem(itemId: string) {
    setSelectedItemIds((prev) =>
      prev.includes(itemId)
        ? prev.filter((id) => id !== itemId)
        : [...prev, itemId]
    );
  }

  async function sendMessage(textToSend: string) {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;
    const requestSessionId = chatSessionIdRef.current;

    setErrorMsg(null);
    const historyForApi = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    const nextHistory: ChatTurnMessage[] = [
      ...messages,
      { role: "user", content: trimmed },
    ];
    setMessages(nextHistory);
    setInput("");
    setSending(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          history: historyForApi,
        }),
      });
      const data = await res.json();
      if (requestSessionId !== chatSessionIdRef.current) return;
      if (!res.ok) {
        throw new Error(data.error || "Unable to reach the AI Sales Advisor.");
      }

      const matchedOptions: PublicInventoryItem[] = Array.isArray(
        data.matchedOptions
      )
        ? data.matchedOptions
        : [];
      const followUpActions: string[] = Array.isArray(data.suggestedActions)
        ? data.suggestedActions
        : [];

      setMessages([
        ...nextHistory,
        {
          role: "assistant",
          content: String(data.reply ?? ""),
          options: matchedOptions,
          followUpActions,
        },
      ]);
      if (matchedOptions.length > 0) {
        setActiveSpecMatches(matchedOptions);
        setLastSpecQuery(trimmed);
        setActiveCategory("All");
        setCatalogFilter("");
      }
      await onQuoteUpdated(
        () => requestSessionId === chatSessionIdRef.current
      );
    } catch (err) {
      if (requestSessionId === chatSessionIdRef.current) {
        const msg = err instanceof Error ? err.message : "Request failed.";
        setErrorMsg(msg);
      }
    } finally {
      if (requestSessionId === chatSessionIdRef.current) {
        setSending(false);
      }
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void sendMessage(input);
  }

  const displayStoreName =
    storeStatus.storeName || "Computer Retail Storefront";
  const displayStoreLocation =
    storeStatus.storeLocationGstin ||
    "Store location & GSTIN awaiting owner configuration";

  return (
    <div className="space-y-8">
      {/* Live Storefront Architectural Header */}
      <section className="no-print bg-slate-900 text-white rounded-2xl px-5 sm:px-7 py-5 sm:py-6 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5 shadow-xs">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium text-slate-300">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <Store className="w-3.5 h-3.5 text-blue-400 shrink-0" aria-hidden="true" />
              <span>Authorized Hardware Showroom</span>
            </span>
            <span aria-hidden="true" className="hidden sm:inline text-slate-600">
              ·
            </span>
            <span className="hidden sm:inline tabular-nums text-slate-300">
              Live Dataset Pricing
            </span>
          </div>

          <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight text-balance">
            {displayStoreName}
          </h1>

          <p className="text-xs sm:text-sm text-slate-300 flex items-start sm:items-center gap-1.5">
            <MapPin
              className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5 sm:mt-0"
              aria-hidden="true"
            />
            <span>{displayStoreLocation}</span>
          </p>
        </div>

        {/* Storefront Tabular Parameters Strip */}
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-4 sm:gap-0 sm:divide-x sm:divide-slate-700/80 shrink-0">
          <div className="sm:pr-5">
            <div className="text-[11px] text-slate-400">Active Catalog</div>
            <div className="text-sm font-semibold text-white tabular-nums mt-0.5">
              {storeStatus.hasDataset
                ? `${storeStatus.itemCount} SKU${storeStatus.itemCount === 1 ? "" : "s"}`
                : "Awaiting upload"}
            </div>
          </div>
          <div className="sm:px-5">
            <div className="text-[11px] text-slate-400">GST Rate</div>
            <div className="text-sm font-semibold text-white tabular-nums mt-0.5">
              {storeStatus.gstRatePercent}%
            </div>
          </div>
          <div className="sm:pl-5">
            <div className="text-[11px] text-slate-400">Quote Validity</div>
            <div className="text-sm font-semibold text-white tabular-nums mt-0.5">
              {storeStatus.quoteValidityDays} Day
              {storeStatus.quoteValidityDays === 1 ? "" : "s"}
            </div>
          </div>
          {!storeStatus.hasDataset && (
            <div className="sm:pl-5 w-full sm:w-auto">
              <button
                type="button"
                onClick={onOpenAdmin}
                className="w-full sm:w-auto px-3.5 py-2 text-xs font-semibold text-slate-900 bg-white hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Upload in Admin
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Main Workspace: Customer AI Advisor (Left) + Quotation Document (Right) */}
      <div
        id="advisor-workspace"
        className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch"
      >
        {/* Chat Column */}
        <section className="no-print lg:col-span-8 bg-white border border-slate-200 rounded-2xl flex flex-col min-h-[520px] shadow-xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4 bg-white">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Customer AI Advisor
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Compare store hardware by workload, specs, or budget and generate official GST quotes.
              </p>
            </div>
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  chatSessionIdRef.current += 1;
                  setSending(false);
                  setInput("");
                  setMessages([]);
                  setSelectedItemIds([]);
                  setActiveSpecMatches(null);
                  setLastSpecQuery(null);
                  setErrorMsg(null);
                  onNewChat();
                }}
                className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                New Chat
              </button>
            )}
          </div>

          {/* Conversation Viewport */}
          <div
            ref={chatScrollRef}
            className="flex-1 overflow-y-auto px-5 py-5 space-y-4 max-h-[520px] bg-[#fafbfc]"
          >
            {messages.length === 0 ? (
              <div className="py-8 sm:py-12 max-w-xl mx-auto space-y-6">
                <div className="text-center space-y-2">
                  <div className="w-10 h-10 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 inline-flex items-center justify-center mx-auto">
                    <Cpu className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <h3 className="text-base sm:text-lg font-bold text-slate-900 text-balance">
                    {storeStatus.hasDataset
                      ? "How can we help configure your system today?"
                      : "Store catalog is currently being updated"}
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                    {storeStatus.hasDataset
                      ? "Describe your target specifications, use case, or budget below. Matching store inventory and exact GST calculations appear instantly."
                      : "The store owner has not uploaded an inventory sheet yet. Switch to Store Owner Setup (Admin) to upload a .csv or .xlsx catalog."}
                  </p>
                </div>

                {/* Crisp 3-Step Workflow Guide (No nested cards, subtle hairlines) */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t border-slate-200/80 text-left">
                  <div className="space-y-1">
                    <div className="font-mono text-[11px] font-semibold text-blue-700">
                      01 · Ask Specs
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Share your budget, processor, RAM, or PC build goal.
                    </p>
                  </div>
                  <div className="space-y-1">
                    <div className="font-mono text-[11px] font-semibold text-blue-700">
                      02 · Compare SKUs
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Review matching stock options and GST totals side by side.
                    </p>
                  </div>
                  <div className="space-y-1">
                    <div className="font-mono text-[11px] font-semibold text-blue-700">
                      03 · Official Quote
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Provide name & phone to generate an approved GST quotation.
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              messages.map((msg, idx) => {
                const isLatestAssistant =
                  msg.role === "assistant" && idx === messages.length - 1;
                return (
                  <div
                    key={idx}
                    className={
                      msg.role === "user"
                        ? "flex justify-end"
                        : "flex flex-col items-start gap-3"
                    }
                  >
                    <div
                      className={
                        msg.role === "user"
                          ? "max-w-[85%] rounded-2xl rounded-br-sm px-4 py-3 bg-slate-900 text-white text-sm leading-relaxed shadow-xs"
                          : "w-full rounded-xl px-4 py-3.5 bg-white border border-slate-200/90 text-slate-800"
                      }
                    >
                      {msg.role === "user" ? (
                        <p className="whitespace-pre-wrap">{msg.content}</p>
                      ) : (
                        <MarkdownView content={msg.content} />
                      )}
                    </div>

                    {/* Inline Matching Store Options */}
                    {msg.role === "assistant" &&
                      msg.options &&
                      msg.options.length > 0 && (
                        <div className="w-full space-y-2.5">
                          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                            <span>
                              Matching Store Options ({msg.options.length}) ·
                              Prices Excl. GST
                            </span>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            {msg.options.map((opt) => {
                              const isSelected = selectedItemIds.includes(
                                opt.item_id
                              );
                              return (
                                <div
                                  key={opt.item_id}
                                  className={`rounded-xl border p-3.5 transition-all duration-150 flex flex-col justify-between gap-3 bg-white ${
                                    isSelected
                                      ? "border-blue-600 ring-1 ring-blue-600/20"
                                      : "border-slate-200 hover:border-slate-300"
                                  }`}
                                >
                                  <div className="space-y-1">
                                    <div className="flex items-center justify-between gap-2 text-xs">
                                      <span className="text-slate-500">
                                        {opt.category} ·{" "}
                                        <span
                                          className={`font-medium ${getStockTextColor(opt.stock_status)}`}
                                        >
                                          {opt.stock_status}
                                        </span>
                                      </span>
                                      <span className="font-mono text-slate-500">
                                        {opt.item_id}
                                      </span>
                                    </div>
                                    <div className="text-sm font-semibold text-slate-900">
                                      {opt.model_name}
                                    </div>
                                    <p className="text-xs text-slate-600 leading-relaxed">
                                      {opt.specs}
                                    </p>
                                  </div>

                                  <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-slate-100">
                                    <div>
                                      <div className="text-sm font-bold text-slate-900 tabular-nums">
                                        ₹
                                        {opt.selling_price.toLocaleString(
                                          "en-IN",
                                          {
                                            minimumFractionDigits: 2,
                                            maximumFractionDigits: 2,
                                          }
                                        )}
                                      </div>
                                      <div className="text-[11px] text-slate-500">
                                        Before GST
                                      </div>
                                    </div>

                                    <button
                                      type="button"
                                      onClick={() =>
                                        toggleSelectItem(opt.item_id)
                                      }
                                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                        isSelected
                                          ? "bg-blue-700 text-white"
                                          : "bg-slate-100 text-slate-800 hover:bg-slate-200"
                                      }`}
                                    >
                                      {isSelected && (
                                        <Check
                                          className="w-3.5 h-3.5"
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span>
                                        {isSelected
                                          ? "Selected"
                                          : "Select Option"}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                    {/* Follow-up Action Options */}
                    {isLatestAssistant &&
                      msg.followUpActions &&
                      msg.followUpActions.length > 0 && (
                        <div className="w-full space-y-1.5">
                          <div className="text-xs font-medium text-slate-500">
                            Suggested Next Steps
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {msg.followUpActions.map((action) => (
                              <button
                                key={action}
                                type="button"
                                disabled={sending}
                                onClick={() => void sendMessage(action)}
                                className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
                              >
                                {action}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                  </div>
                );
              })
            )}

            {sending && (
              <div className="flex justify-start">
                <div className="rounded-xl px-4 py-3 bg-white border border-slate-200 text-xs font-medium text-slate-600">
                  Checking live catalog & calculating GST pricing...
                </div>
              </div>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700"
              >
                {errorMsg}
              </div>
            )}
          </div>

          {/* Selected Options Action Bar */}
          {selectedItemIds.length > 0 && (
            <div className="px-5 py-3 border-t border-slate-200 bg-blue-50/70 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 text-xs text-slate-700">
                <span>
                  Selected ({selectedItemIds.length}):{" "}
                  <span className="font-mono font-semibold text-slate-900">
                    {selectedItemIds.join(", ")}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedItemIds([])}
                  aria-label="Clear selected items"
                  className="p-0.5 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={sending}
                  onClick={() =>
                    void sendMessage(
                      `Calculate the GST-inclusive total for item IDs: ${selectedItemIds.join(", ")}`
                    )
                  }
                  className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                >
                  Calculate GST Total
                </button>
                <button
                  type="button"
                  disabled={sending}
                  onClick={() =>
                    void sendMessage(
                      `I want to generate an official quotation for item IDs: ${selectedItemIds.join(", ")}. Please ask me for any details you need.`
                    )
                  }
                  className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                >
                  Quote Selected
                </button>
              </div>
            </div>
          )}

          {/* Quick-Prompt Suggestions & Input Composer */}
          <div className="px-5 py-4 border-t border-slate-200 bg-white space-y-3">
            <div className="flex flex-wrap gap-2">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={sending}
                  onClick={() => void sendMessage(prompt)}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 hover:border-slate-300 hover:bg-slate-100 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  {prompt}
                </button>
              ))}
            </div>

            <form onSubmit={handleSubmit} className="flex items-center gap-2.5">
              <label htmlFor="customer-chat-input" className="sr-only">
                Ask the AI Sales Advisor
              </label>
              <input
                id="customer-chat-input"
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask for laptops, custom PCs, specs, or share name & phone for a quote..."
                disabled={sending}
                className="flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600"
              />
              <button
                type="submit"
                disabled={sending || !input.trim()}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Send className="w-4 h-4" aria-hidden="true" />
                <span>Send</span>
              </button>
            </form>
          </div>
        </section>

        {/* Official Quotation Document & Payment Column */}
        <aside
          id="quotation-panel"
          className="lg:col-span-4 bg-white border border-slate-200 rounded-2xl p-5 flex flex-col space-y-4 shadow-xs"
        >
          <div className="no-print flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Quotation Document
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Official GST document & vendor-approved checkout
              </p>
            </div>
            <FileText
              className="w-4 h-4 text-slate-400 shrink-0 mt-1"
              aria-hidden="true"
            />
          </div>

          {storeStatus.latestQuote ? (
            <QuotationDocumentView
              quote={storeStatus.latestQuote}
              onRefreshStatus={onQuoteUpdated}
              onQuotePaid={onQuotePaid}
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center px-5 py-12 text-center space-y-2.5 border-t border-slate-100">
              <FileText className="w-6 h-6 text-slate-300" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-800">
                  No quotation generated yet
                </p>
                <p className="text-xs text-slate-500 leading-relaxed max-w-xs">
                  Select items from the catalog or advisor, then share your name and phone number. Your official quotation sheet will render here.
                </p>
              </div>
            </div>
          )}
        </aside>
      </div>

      {/* Store Products & Specification Matches Below Customer AI Advisor */}
      <StoreCatalogSection
        catalogItems={storeStatus.catalogItems ?? []}
        hasDataset={storeStatus.hasDataset}
        activeSpecMatches={activeSpecMatches}
        lastSpecQuery={lastSpecQuery}
        catalogFilter={catalogFilter}
        activeCategory={activeCategory}
        onChangeCategory={setActiveCategory}
        onChangeFilter={setCatalogFilter}
        onClearSpecFilter={() => {
          setActiveSpecMatches(null);
          setLastSpecQuery(null);
        }}
        selectedItemIds={selectedItemIds}
        onToggleSelect={toggleSelectItem}
        sending={sending}
        onSendPrompt={(prompt) => void sendMessage(prompt)}
        onOpenAdmin={onOpenAdmin}
      />
    </div>
  );
}

interface StoreCatalogSectionProps {
  catalogItems: PublicInventoryItem[];
  hasDataset: boolean;
  activeSpecMatches: PublicInventoryItem[] | null;
  lastSpecQuery: string | null;
  catalogFilter: string;
  activeCategory: string;
  onChangeCategory: (cat: string) => void;
  onChangeFilter: (val: string) => void;
  onClearSpecFilter: () => void;
  selectedItemIds: string[];
  onToggleSelect: (itemId: string) => void;
  sending: boolean;
  onSendPrompt: (prompt: string) => void;
  onOpenAdmin: () => void;
}

function StoreCatalogSection({
  catalogItems,
  hasDataset,
  activeSpecMatches,
  lastSpecQuery,
  catalogFilter,
  activeCategory,
  onChangeCategory,
  onChangeFilter,
  onClearSpecFilter,
  selectedItemIds,
  onToggleSelect,
  sending,
  onSendPrompt,
  onOpenAdmin,
}: StoreCatalogSectionProps) {
  const isSpecFiltered =
    activeSpecMatches !== null && activeSpecMatches.length > 0;
  const baseList = isSpecFiltered ? activeSpecMatches : catalogItems;

  const categories = useMemo(() => {
    const unique = Array.from(
      new Set(baseList.map((it) => it.category.trim()).filter(Boolean))
    );
    return ["All", ...unique];
  }, [baseList]);

  const effectiveCategory = categories.includes(activeCategory)
    ? activeCategory
    : "All";

  const filteredProducts = useMemo(() => {
    const categoryFiltered =
      effectiveCategory === "All"
        ? baseList
        : baseList.filter(
            (item) =>
              item.category.trim().toLowerCase() ===
              effectiveCategory.toLowerCase()
          );

    const q = catalogFilter.trim().toLowerCase();
    if (!q) return categoryFiltered;
    const tokens = q.split(/\s+/).filter(Boolean);
    return categoryFiltered.filter((item) => {
      const hay =
        `${item.item_id} ${item.category} ${item.model_name} ${item.specs} ${item.stock_status}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [baseList, effectiveCategory, catalogFilter]);

  return (
    <section
      id="store-catalog"
      aria-label="Store Products Catalog"
      className="no-print space-y-4 pt-2"
    >
      {/* Toolbar Directly on Canvas (Avoids nested cards-within-cards) */}
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4 pb-3 border-b border-slate-200">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-lg sm:text-xl font-bold text-slate-900 tracking-tight">
              {isSpecFiltered
                ? `Products Matching Specifications (${filteredProducts.length})`
                : `All Store Products (${filteredProducts.length})`}
            </h2>
            {isSpecFiltered && (
              <button
                type="button"
                onClick={onClearSpecFilter}
                className="px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors whitespace-nowrap cursor-pointer"
              >
                Show All Products ({catalogItems.length})
              </button>
            )}
          </div>
          <p
            className="text-xs sm:text-sm text-slate-500 max-w-2xl truncate"
            title={
              isSpecFiltered && lastSpecQuery
                ? `Showing all catalog items matching "${lastSpecQuery}"`
                : undefined
            }
          >
            {isSpecFiltered && lastSpecQuery
              ? `Matching specs for "${lastSpecQuery}" · Prices Excl. GST`
              : "Live store inventory · Every SKU displayed below before GST"}
          </p>
        </div>

        {hasDataset && (
          <div className="flex flex-wrap items-center gap-2.5">
            {categories.length > 2 && (
              <div
                role="tablist"
                aria-label="Filter catalog by category"
                className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/70 rounded-lg"
              >
                {categories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={effectiveCategory === cat}
                    onClick={() => onChangeCategory(cat)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      effectiveCategory === cat
                        ? "bg-white text-slate-900 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            )}

            <div className="relative w-full sm:w-64">
              <Search
                className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <label htmlFor="catalog-spec-filter" className="sr-only">
                Filter products by specification or model
              </label>
              <input
                id="catalog-spec-filter"
                type="text"
                value={catalogFilter}
                onChange={(e) => onChangeFilter(e.target.value)}
                placeholder="Filter by spec, model, SKU..."
                className="w-full bg-white border border-slate-300 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600"
              />
            </div>

            {selectedItemIds.length > 0 && (
              <button
                type="button"
                disabled={sending}
                onClick={() =>
                  onSendPrompt(
                    `Calculate the GST-inclusive total for item IDs: ${selectedItemIds.join(", ")}`
                  )
                }
                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Quote Selected ({selectedItemIds.length})
              </button>
            )}
          </div>
        )}
      </div>

      {!hasDataset ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-2xl py-10 px-6 text-center space-y-2.5">
          <p className="text-sm font-semibold text-slate-800">
            No store catalog uploaded yet
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
            Every SKU from your store dataset will appear here automatically as soon as you upload a .csv or .xlsx inventory sheet in Admin.
          </p>
          <button
            type="button"
            onClick={onOpenAdmin}
            className="mt-1 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
          >
            Upload Catalog in Admin
          </button>
        </div>
      ) : filteredProducts.length === 0 ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-2xl py-10 px-6 text-center space-y-2">
          <p className="text-sm font-semibold text-slate-800">
            No products match your current filter
          </p>
          <button
            type="button"
            onClick={() => {
              onChangeFilter("");
              onChangeCategory("All");
            }}
            className="text-xs font-semibold text-blue-700 hover:underline cursor-pointer"
          >
            Reset filters
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredProducts.map((item) => {
            const isSelected = selectedItemIds.includes(item.item_id);
            return (
              <div
                key={item.item_id}
                className={`rounded-2xl border p-5 flex flex-col justify-between gap-4 bg-white transition-all duration-150 hover:-translate-y-0.5 hover:shadow-sm ${
                  isSelected
                    ? "border-blue-600 ring-1 ring-blue-600/20"
                    : "border-slate-200"
                }`}
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-500 font-medium">
                      {item.category} ·{" "}
                      <span className={getStockTextColor(item.stock_status)}>
                        {item.stock_status}
                      </span>
                    </span>
                    <span className="font-mono text-slate-500">
                      {item.item_id}
                    </span>
                  </div>

                  <h3 className="text-base font-bold text-slate-900 leading-snug">
                    {item.model_name}
                  </h3>

                  <p className="text-xs text-slate-600 leading-relaxed pt-2 border-t border-slate-100">
                    {item.specs}
                  </p>
                </div>

                <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-base font-bold text-slate-900 tabular-nums">
                      ₹
                      {item.selling_price.toLocaleString("en-IN", {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </div>
                    <div className="text-[11px] text-slate-500">Before GST</div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() =>
                        onSendPrompt(
                          `Show products with the same specifications as ${item.model_name} (${item.specs}) and calculate GST for ${item.item_id}`
                        )
                      }
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                    >
                      Similar Specs
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleSelect(item.item_id)}
                      className={`inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                        isSelected
                          ? "bg-blue-700 text-white"
                          : "bg-slate-900 text-white hover:bg-slate-800"
                      }`}
                    >
                      {isSelected && (
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>{isSelected ? "Selected" : "Select"}</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
