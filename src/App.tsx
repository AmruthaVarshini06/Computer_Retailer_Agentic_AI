import { useCallback, useEffect, useRef, useState } from "react";
import { AdminSetupTab } from "./components/AdminSetupTab.tsx";
import { CustomerAdvisorTab } from "./components/CustomerAdvisorTab.tsx";
import type { PublicStoreStatus } from "./shared/types.ts";

type ActiveTab = "customer" | "admin";

const INITIAL_STATUS: PublicStoreStatus = {
  storeName: "",
  storeLocationGstin: "",
  gstRatePercent: 18,
  quoteValidityDays: 3,
  onDemandAdvancePercent: 20,
  hasDataset: false,
  itemCount: 0,
  catalogItems: [],
  latestQuote: null,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("customer");
  const [storeStatus, setStoreStatus] =
    useState<PublicStoreStatus>(INITIAL_STATUS);
  const dismissedQuoteIdRef = useRef<string | null>(null);

  const refreshPublicStore = useCallback(
    async (shouldApply?: () => boolean) => {
      try {
        const res = await fetch("/api/store/public");
        if (res.ok) {
          const data = (await res.json()) as PublicStoreStatus;
          if (shouldApply && !shouldApply()) return;
          const latestQuote =
            data.latestQuote?.quoteId === dismissedQuoteIdRef.current
              ? null
              : data.latestQuote;
          if (
            latestQuote &&
            latestQuote.quoteId !== dismissedQuoteIdRef.current
          ) {
            dismissedQuoteIdRef.current = null;
          }
          setStoreStatus({ ...data, latestQuote });
        }
      } catch {
        // Retain last known public store state if transient fetch fails
      }
    },
    []
  );

  useEffect(() => {
    void refreshPublicStore();
  }, [refreshPublicStore]);

  const brandTitle = storeStatus.storeName.trim() || "Retail Quote AI";

  function handleJumpToSection(sectionId: string) {
    setActiveTab("customer");
    window.requestAnimationFrame(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: "smooth" });
    });
  }

  function handleNewChat() {
    const quoteId = storeStatus.latestQuote?.quoteId;
    if (quoteId) dismissedQuoteIdRef.current = quoteId;
    setStoreStatus((prev) => ({ ...prev, latestQuote: null }));
  }

  return (
    <div className="min-h-screen bg-[#f4f6f9] text-slate-900 flex flex-col">
      {/* Top Navigation Bar (Strict 1-row, 3-zone contract) */}
      <header className="no-print bg-white border-b border-slate-200/90">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4 md:gap-8">
          {/* Zone 1: Single-element brand wordmark */}
          <button
            type="button"
            onClick={() => {
              setActiveTab("customer");
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            className="font-display text-base sm:text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 truncate max-w-[165px] sm:max-w-xs cursor-pointer text-left"
          >
            {brandTitle}
          </button>

          {/* Zone 2: Clean typographic navigation links */}
          <nav
            aria-label="Primary Navigation"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600"
          >
            <button
              type="button"
              onClick={() => handleJumpToSection("advisor-workspace")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeTab === "customer"
                  ? "text-slate-900 border-blue-700"
                  : "border-transparent hover:text-slate-900"
              }`}
            >
              AI Advisor
            </button>
            <button
              type="button"
              onClick={() => handleJumpToSection("store-catalog")}
              className="py-1 border-b-2 border-transparent hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Product Catalog
            </button>
            <button
              type="button"
              onClick={() => handleJumpToSection("quotation-panel")}
              className="py-1 border-b-2 border-transparent hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Quotation
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("admin")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeTab === "admin"
                  ? "text-slate-900 border-blue-700"
                  : "border-transparent hover:text-slate-900"
              }`}
            >
              Admin Setup
            </button>
          </nav>

          {/* Zone 3: Single primary workspace switch CTA */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                if (activeTab === "customer") {
                  setActiveTab("admin");
                } else {
                  setActiveTab("customer");
                  void refreshPublicStore();
                }
              }}
              className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === "customer"
                  ? "bg-slate-900 text-white hover:bg-slate-800"
                  : "bg-blue-700 text-white hover:bg-blue-800"
              }`}
            >
              {activeTab === "customer"
                ? "Store Owner Setup (Admin)"
                : "Customer AI Advisor"}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5 sm:py-7">
        <div className={activeTab === "customer" ? "" : "hidden"}>
          <CustomerAdvisorTab
            storeStatus={storeStatus}
            onQuoteUpdated={refreshPublicStore}
            onQuotePaid={(updated) => {
              if (dismissedQuoteIdRef.current !== updated.quoteId) {
                setStoreStatus((prev) => ({ ...prev, latestQuote: updated }));
              }
            }}
            onNewChat={handleNewChat}
            onOpenAdmin={() => setActiveTab("admin")}
          />
        </div>
        <div className={activeTab === "admin" ? "" : "hidden"}>
          <AdminSetupTab
            onStoreUpdated={refreshPublicStore}
            isActive={activeTab === "admin"}
          />
        </div>
      </main>

      {/* Clean Minimal Footer */}
      <footer className="no-print border-t border-slate-200/80 bg-white mt-auto">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            {brandTitle} · Live GST Quotation & Hardware Advisory
          </span>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => {
                setActiveTab("customer");
                void refreshPublicStore();
              }}
              className="hover:text-slate-900 transition-colors cursor-pointer whitespace-nowrap"
            >
              Customer AI Advisor
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => setActiveTab("admin")}
              className="hover:text-slate-900 transition-colors cursor-pointer whitespace-nowrap"
            >
              Store Owner Setup (Admin)
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
