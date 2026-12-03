import { useState } from "react";

const EMPTY_PRODUCT = {
  item_id: "",
  category: "",
  model_name: "",
  specs: "",
  buy_price: "",
  margin_percent: "",
  stock_status: "In Stock",
};

export function ManualInventoryForm({ onProductAdded }) {
  const [product, setProduct] = useState(EMPTY_PRODUCT);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);

  function updateField(field, value) {
    setProduct((previous) => ({ ...previous, [field]: value }));
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setFeedback(null);

    try {
      const response = await fetch("/api/admin/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(product),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Unable to add product.");
      }
      if (!Array.isArray(data.inventory) || typeof data.message !== "string") {
        throw new Error("The server returned an invalid inventory response.");
      }
      onProductAdded(data.inventory);
      setProduct(EMPTY_PRODUCT);
      setFeedback({ type: "success", text: data.message });
    } catch (error) {
      setFeedback({
        type: "error",
        text: error instanceof Error ? error.message : "Unable to add product.",
      });
    } finally {
      setSaving(false);
    }
  }

  const inputClass =
    "w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-900 focus:border-blue-600";

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-4"
    >
      <div>
        <h3 className="text-sm font-bold text-slate-900">Add Product Manually</h3>
        <p className="text-xs text-slate-500 mt-1">
          This adds one product to the existing catalog. Leave margin blank to use the store default.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        <label className="text-xs font-semibold text-slate-700 space-y-1">
          <span>Item ID *</span>
          <input
            required
            maxLength={100}
            value={product.item_id}
            onChange={(event) => updateField("item_id", event.target.value)}
            className={inputClass}
            placeholder="e.g. LAP-001"
          />
        </label>
        <label className="text-xs font-semibold text-slate-700 space-y-1">
          <span>Category *</span>
          <input
            required
            maxLength={100}
            value={product.category}
            onChange={(event) => updateField("category", event.target.value)}
            className={inputClass}
            placeholder="e.g. Laptop"
          />
        </label>
        <label className="text-xs font-semibold text-slate-700 space-y-1">
          <span>Model name *</span>
          <input
            required
            maxLength={200}
            value={product.model_name}
            onChange={(event) => updateField("model_name", event.target.value)}
            className={inputClass}
            placeholder="Product model"
          />
        </label>
        <label className="text-xs font-semibold text-slate-700 space-y-1 sm:col-span-2 lg:col-span-3">
          <span>Specifications *</span>
          <textarea
            required
            maxLength={2000}
            rows={2}
            value={product.specs}
            onChange={(event) => updateField("specs", event.target.value)}
            className={inputClass}
            placeholder="CPU, RAM, storage, display, or other relevant details"
          />
        </label>
        <label className="text-xs font-semibold text-slate-700 space-y-1">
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
        <label className="text-xs font-semibold text-slate-700 space-y-1">
          <span>Margin % (optional)</span>
          <input
            type="number"
            min="0"
            step="0.1"
            value={product.margin_percent}
            onChange={(event) => updateField("margin_percent", event.target.value)}
            className={inputClass}
            placeholder="Use store default"
          />
        </label>
        <label className="text-xs font-semibold text-slate-700 space-y-1">
          <span>Stock status</span>
          <input
            maxLength={100}
            value={product.stock_status}
            onChange={(event) => updateField("stock_status", event.target.value)}
            className={inputClass}
          />
        </label>
      </div>

      {feedback && (
        <p
          role={feedback.type === "error" ? "alert" : "status"}
          className={`text-xs font-medium ${
            feedback.type === "error" ? "text-red-700" : "text-emerald-700"
          }`}
        >
          {feedback.text}
        </p>
      )}

      <button
        type="submit"
        disabled={saving}
        className="px-4 py-2 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-400 rounded-lg"
      >
        {saving ? "Adding product..." : "Add Product"}
      </button>
    </form>
  );
}
