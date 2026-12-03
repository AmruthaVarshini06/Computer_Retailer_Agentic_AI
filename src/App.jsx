import { useCallback, useEffect, useState } from "react";
import { AuthScreen } from "./components/AuthScreen.jsx";
import { AdminSetupTab } from "./components/AdminSetupTab.jsx";
import { CustomerAdvisorTab } from "./components/CustomerAdvisorTab.jsx";

const INITIAL_STATUS = {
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

function App() {
  const [user, setUser] = useState(undefined);
  const [storeStatus, setStoreStatus] = useState(INITIAL_STATUS);
  const [authError, setAuthError] = useState("");

  const refreshPublicStore = useCallback(async (shouldApply) => {
    try {
      const response = await fetch("/api/store/public");
      if (response.status === 401) {
        setUser(null);
        return;
      }
      if (!response.ok) {
        throw new Error("Unable to load the store catalog.");
      }
      const data = await response.json();
      if (shouldApply && !shouldApply()) return;
      setStoreStatus(data);
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : "Unable to load the store."
      );
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me")
      .then((response) => response.json())
      .then((data) => {
        if (active) setUser(data.user ?? null);
      })
      .catch(() => {
        if (active) setUser(null);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (user?.role === "customer") {
      void refreshPublicStore();
    }
  }, [user, refreshPublicStore]);

  const handleLogout = useCallback(async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    setUser(null);
    setStoreStatus(INITIAL_STATUS);
    setAuthError("");
  }, []);

  if (user === undefined) {
    return (
      <main className="min-h-screen flex items-center justify-center text-sm text-slate-600">
        Loading your secure workspace...
      </main>
    );
  }

  if (!user) {
    return (
      <>
        <AuthScreen
          onAuthenticated={(authenticatedUser) => {
            setAuthError("");
            setUser(authenticatedUser);
          }}
        />
        {authError && (
          <p
            role="alert"
            className="fixed bottom-4 left-1/2 -translate-x-1/2 rounded-lg bg-red-50 border border-red-200 px-4 py-2 text-sm text-red-700"
          >
            {authError}
          </p>
        )}
      </>
    );
  }

  const brandTitle =
    user.role === "customer"
      ? storeStatus.storeName.trim() || "Retail Quote AI"
      : "Vendor Workspace";

  return (
    <div className="min-h-screen bg-[#f4f6f9] text-slate-900 flex flex-col">
      <header className="bg-white border-b border-slate-200/90">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
          <span className="font-display text-base sm:text-lg font-bold tracking-tight truncate">
            {brandTitle}
          </span>
          <div className="flex items-center gap-3">
            <span className="hidden sm:inline text-xs text-slate-600">
              {user.role === "customer" ? user.email : user.username}
            </span>
            <span className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide rounded-full bg-slate-100 text-slate-700">
              {user.role}
            </span>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5 sm:py-7">
        {user.role === "customer" ? (
          <CustomerAdvisorTab
            storeStatus={storeStatus}
            onQuoteUpdated={refreshPublicStore}
            onQuotePaid={() => {
              setStoreStatus((previous) => ({
                ...previous,
                latestQuote: null,
              }));
            }}
            onNewChat={() => {
              setStoreStatus((previous) => ({
                ...previous,
                latestQuote: null,
              }));
            }}
          />
        ) : (
          <AdminSetupTab
            account={user}
            onLogout={handleLogout}
            onStoreUpdated={async () => {}}
          />
        )}
      </main>

      <footer className="border-t border-slate-200/80 bg-white mt-auto">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 text-xs text-slate-500">
          {brandTitle} · {user.role === "customer" ? "Customer Storefront" : "Vendor Console"}
        </div>
      </footer>
    </div>
  );
}

export default App;
