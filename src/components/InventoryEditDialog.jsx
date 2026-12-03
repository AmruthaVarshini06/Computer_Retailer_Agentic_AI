import { useState } from "react";

export function InventoryEditDialog({ item, onSaved, onCancel }) {
  const [product, setProduct] = useState({
    category: item.category,
    model_name: item.model_name,
    specs: item.specs,
    buy_price: String(item.buy_price),
    margin_percent:
      item.margin_percent === null ? "" : String(item.margin_percent),
    stock_status: item.stock_status,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  function updateField(field, value) {
    setProduct((previous) => ({ ...previous, [field]: value }));
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");

    try {
      const response = await fetch(
        `/api/admin/inventory/${encodeURIComponent(item.item_id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(product),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to update product.");
      }
      if (!Array.isArray(data.inventory)) {
        throw new Error("The server returned an invalid inventory response.");
      }
      onSaved(data.inventory);
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : "Unable to update product."
      );
    } finally {
      setSaving(false);
    }
  }

  const inputClass =
    "w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-900 focus:border-blue-600";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onCancel();
      }}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-inventory-title"
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-5 shadow-xl space-y-4"
      >
        <div>
          <h2
            id="edit-inventory-title"
            className="text-base font-bold text-slate-900"
          >
            Edit Product
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Item ID <span className="font-mono font-semibold">{item.item_id}</span> cannot be changed.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Category *</span>
            <input
              required
              maxLength={100}
              value={product.category}
              onChange={(event) => updateField("category", event.target.value)}
              className={inputClass}
            />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Model name *</span>
            <input
              required
              maxLength={200}
              value={product.model_name}
              onChange={(event) => updateField("model_name", event.target.value)}
              className={inputClass}
            />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700 sm:col-span-2">
            <span>Specifications *</span>
            <textarea
              required
              maxLength={2000}
              rows={3}
              value={product.specs}
              onChange={(event) => updateField("specs", event.target.value)}
              className={inputClass}
            />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Buy price (INR) *</span>
            <input
              required
              type="number"
              min="0"
              step="0.01"
              value={product.buy_price}
              onChange={(event) => updateField("buy_price", event.target.value)}
              className={inputClass}
            />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Margin % (optional)</span>
            <input
              type="number"
              min="0"
              step="0.1"
              value={product.margin_percent}
              onChange={(event) =>
                updateField("margin_percent", event.target.value)
              }
              className={inputClass}
              placeholder="Use store default"
            />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Stock status</span>
            <input
              maxLength={100}
              value={product.stock_status}
              onChange={(event) =>
                updateField("stock_status", event.target.value)
              }
              className={inputClass}
            />
          </label>
        </div>

        {error && (
          <p role="alert" className="text-xs font-medium text-red-700">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:bg-slate-400"
          >
            {saving ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </form>
    </div>
  );
}
