import { useEffect, useState } from "react";

export function VendorAccountsPanel() {
  const [vendors, setVendors] = useState([]);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);

  async function loadVendors() {
    const response = await fetch("/api/vendor/accounts");
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || "Unable to load vendor accounts.");
    }
    setVendors(data.vendors ?? []);
  }

  useEffect(() => {
    loadVendors()
      .catch((error) => {
        setIsError(true);
        setMessage(
          error instanceof Error ? error.message : "Unable to load vendor accounts."
        );
      })
      .finally(() => setLoading(false));
  }, []);

  async function handleCreate(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setMessage("");
    setIsError(false);
    try {
      const response = await fetch("/api/vendor/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to create vendor account.");
      }
      setVendors(data.vendors ?? []);
      setUsername("");
      setPassword("");
      setMessage("Vendor account created. Share the credentials securely.");
    } catch (error) {
      setIsError(true);
      setMessage(
        error instanceof Error ? error.message : "Unable to create vendor account."
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove(vendorId) {
    setMessage("");
    setIsError(false);
    try {
      const response = await fetch(`/api/vendor/accounts/${vendorId}`, {
        method: "DELETE",
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to remove vendor account.");
      }
      setVendors(data.vendors ?? []);
      setMessage("Vendor account removed.");
    } catch (error) {
      setIsError(true);
      setMessage(
        error instanceof Error ? error.message : "Unable to remove vendor account."
      );
    }
  }

  return (
    <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4 shadow-xs">
      <div>
        <h2 className="text-base font-bold text-slate-900">Vendor Accounts</h2>
        <p className="text-xs text-slate-500 mt-0.5">
          Create separate sign-ins for staff. Vendor passwords are never displayed after creation.
        </p>
      </div>

      <form
        onSubmit={(event) => void handleCreate(event)}
        className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-3 items-end"
      >
        <div>
          <label
            htmlFor="new-vendor-username"
            className="block text-xs font-semibold text-slate-700 mb-1.5"
          >
            Username
          </label>
          <input
            id="new-vendor-username"
            required
            minLength={3}
            maxLength={32}
            pattern="[A-Za-z0-9._-]+"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="off"
            className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label
            htmlFor="new-vendor-password"
            className="block text-xs font-semibold text-slate-700 mb-1.5"
          >
            Temporary password (12+ characters)
          </label>
          <input
            id="new-vendor-password"
            required
            type="password"
            minLength={12}
            maxLength={256}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={saving}
          className="px-4 py-2 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-400 rounded-lg"
        >
          {saving ? "Creating..." : "Add Vendor"}
        </button>
      </form>

      {message && (
        <p
          role="status"
          className={`text-xs ${isError ? "text-red-700" : "text-emerald-700"}`}
        >
          {message}
        </p>
      )}

      {loading ? (
        <p className="text-xs text-slate-500">Loading vendor accounts...</p>
      ) : (
        <ul className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
          {vendors.map((vendor) => (
            <li
              key={vendor.id}
              className="flex items-center justify-between gap-3 px-3.5 py-3"
            >
              <span className="text-sm font-medium text-slate-800">
                {vendor.username}
                {vendor.is_owner ? (
                  <span className="ml-2 text-[10px] uppercase tracking-wide text-blue-700">
                    Owner
                  </span>
                ) : null}
              </span>
              {!vendor.is_owner && (
                <button
                  type="button"
                  onClick={() => void handleRemove(vendor.id)}
                  className="text-xs font-medium text-red-700 hover:underline"
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
