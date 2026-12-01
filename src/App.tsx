import { useCallback, useEffect, useState } from "react";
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
  latestQuote: null,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("customer");
  const [storeStatus, setStoreStatus] =
    useState<PublicStoreStatus>(INITIAL_STATUS);

  const refreshPublicStore = useCallback(async () => {
    try {
      const res = await fetch("/api/store/public");
      if (res.ok) {
        const data = (await res.json()) as PublicStoreStatus;
        setStoreStatus(data);
      }
    } catch {
      // Retain last known public store state if transient fetch fails
    }
  }, []);

  useEffect(() => {
    void refreshPublicStore();
  }, [refreshPublicStore]);

  const brandTitle = storeStatus.storeName.trim() || "Retail Quote AI";

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Top Navigation Bar (3-Zone Contract) */}
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3 flex flex-wrap md:flex-nowrap items-center justify-between gap-3 md:gap-8">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 truncate max-w-[200px] sm:max-w-xs">
            {brandTitle}
          </span>

          <nav
            aria-label="Workspace Tabs"
            className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-full md:w-auto justify-center shrink-0"
          >
            <button
              type="button"
              onClick={() => {
                setActiveTab("customer");
                void refreshPublicStore();
              }}
              className={`flex-1 md:flex-initial px-3 sm:px-3.5 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === "customer"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Customer AI Advisor
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("admin")}
              className={`flex-1 md:flex-initial px-3 sm:px-3.5 py-1.5 text-xs sm:text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === "admin"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Store Owner Setup (Admin)
            </button>
          </nav>

          <div className="hidden md:flex items-center shrink-0">
            <button
              type="button"
              onClick={() =>
                setActiveTab(activeTab === "customer" ? "admin" : "customer")
              }
              className="text-xs font-medium text-slate-600 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {activeTab === "customer"
                ? "Owner Access"
                : "Back to Customer View"}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6">
        {activeTab === "customer" ? (
          <CustomerAdvisorTab
            storeStatus={storeStatus}
            onQuoteUpdated={refreshPublicStore}
            onOpenAdmin={() => setActiveTab("admin")}
          />
        ) : (
          <AdminSetupTab onStoreUpdated={refreshPublicStore} />
        )}
      </main>
    </div>
  );
}
