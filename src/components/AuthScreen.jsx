import { useState } from "react";
import { ShieldCheck, UserRound } from "lucide-react";

export function AuthScreen({ onAuthenticated }) {
  const [role, setRole] = useState("customer");
  const [isRegistering, setIsRegistering] = useState(false);
  const [name, setName] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError("");

    const endpoint = isRegistering
      ? "/api/auth/customer/register"
      : `/api/auth/${role}/login`;
    const body = isRegistering
      ? { name, email: identifier, password }
      : {
          [role === "customer" ? "email" : "username"]: identifier,
          password,
        };

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to sign in.");
      }
      onAuthenticated(data.user);
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : "Request failed."
      );
    } finally {
      setSubmitting(false);
    }
  }

  function chooseRole(nextRole) {
    setRole(nextRole);
    setIsRegistering(false);
    setIdentifier("");
    setPassword("");
    setError("");
  }

  return (
    <main className="min-h-screen bg-[#f4f6f9] flex items-center justify-center px-4 py-10">
      <section className="w-full max-w-md bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
        <div className="bg-slate-900 text-white px-6 py-6">
          <p className="text-xs font-medium text-slate-300">Retail Quote AI</p>
          <h1 className="text-2xl font-bold mt-1">Sign in to continue</h1>
          <p className="text-sm text-slate-300 mt-2">
            Customer and vendor workspaces are kept separate.
          </p>
        </div>

        <div className="p-6 space-y-5">
          <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 rounded-xl">
            <button
              type="button"
              onClick={() => chooseRole("customer")}
              aria-pressed={role === "customer"}
              className={`inline-flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-semibold rounded-lg ${
                role === "customer"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600"
              }`}
            >
              <UserRound className="w-4 h-4" aria-hidden="true" />
              Customer
            </button>
            <button
              type="button"
              onClick={() => chooseRole("vendor")}
              aria-pressed={role === "vendor"}
              className={`inline-flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-semibold rounded-lg ${
                role === "vendor"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600"
              }`}
            >
              <ShieldCheck className="w-4 h-4" aria-hidden="true" />
              Vendor
            </button>
          </div>

          <div>
            <h2 className="text-lg font-bold text-slate-900">
              {isRegistering
                ? "Create customer account"
                : `${role === "customer" ? "Customer" : "Vendor"} sign in`}
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              {role === "customer"
                ? "Sign in to browse the catalog and manage your quotations."
                : "Sign in to manage store settings, inventory, and orders."}
            </p>
          </div>

          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
            {isRegistering && (
              <div>
                <label
                  htmlFor="auth-name"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Full name
                </label>
                <input
                  id="auth-name"
                  required
                  minLength={2}
                  maxLength={100}
                  autoComplete="name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  className="w-full border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm focus:border-blue-600"
                />
              </div>
            )}

            <div>
              <label
                htmlFor="auth-identifier"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                {role === "customer" ? "Email address" : "Vendor username"}
              </label>
              <input
                id="auth-identifier"
                required
                type={role === "customer" ? "email" : "text"}
                autoComplete={role === "customer" ? "email" : "username"}
                value={identifier}
                onChange={(event) => setIdentifier(event.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm focus:border-blue-600"
              />
            </div>

            <div>
              <label
                htmlFor="auth-password"
                className="block text-xs font-semibold text-slate-700 mb-1.5"
              >
                Password
              </label>
              <input
                id="auth-password"
                required
                type="password"
                minLength={12}
                maxLength={256}
                autoComplete={isRegistering ? "new-password" : "current-password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm focus:border-blue-600"
              />
              <p className="text-[11px] text-slate-500 mt-1">
                Use at least 12 characters.
              </p>
            </div>

            {error && (
              <p role="alert" className="text-xs font-medium text-red-700">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full px-4 py-2.5 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-400 rounded-lg"
            >
              {submitting
                ? "Please wait..."
                : isRegistering
                  ? "Create account"
                  : "Sign in"}
            </button>
          </form>

          {role === "customer" && (
            <p className="text-center text-xs text-slate-600">
              {isRegistering ? "Already registered?" : "New customer?"}{" "}
              <button
                type="button"
                onClick={() => {
                  setIsRegistering((current) => !current);
                  setError("");
                }}
                className="font-semibold text-blue-700 hover:underline"
              >
                {isRegistering ? "Sign in" : "Create an account"}
              </button>
            </p>
          )}
        </div>
      </section>
    </main>
  );
}
