import React, { useState } from "react";
import {
  CheckCircle2,
  Clock,
  CreditCard,
  ExternalLink,
  Printer,
  RefreshCw,
  XCircle,
} from "lucide-react";
import type { QuotationDocumentData } from "../shared/types.ts";

interface QuotationDocumentViewProps {
  quote: QuotationDocumentData;
  onRefreshStatus: () => Promise<void>;
  onQuotePaid: (updated: QuotationDocumentData) => void;
}

function formatInr(amount: number): string {
  return `₹${amount.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function QuotationDocumentView({
  quote,
  onRefreshStatus,
  onQuotePaid,
}: QuotationDocumentViewProps) {
  const [checking, setChecking] = useState(false);
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState("UPI");
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);

  async function handleRefresh() {
    setChecking(true);
    try {
      await onRefreshStatus();
    } finally {
      setChecking(false);
    }
  }

  async function handleConfirmPayment(e: React.FormEvent) {
    e.preventDefault();
    if (paying) return;
    setPayError(null);
    setPaying(true);

    try {
      const res = await fetch(
        `/api/quotes/${encodeURIComponent(quote.quoteId)}/pay`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paymentMethod }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Unable to process payment.");
      }
      setShowPaymentForm(false);
      onQuotePaid(data.quote as QuotationDocumentData);
    } catch (err) {
      setPayError(err instanceof Error ? err.message : "Payment failed.");
    } finally {
      setPaying(false);
    }
  }

  const statusDisplay = (() => {
    switch (quote.status) {
      case "Approved":
        return {
          icon: CheckCircle2,
          color: "text-emerald-700",
          label: "Vendor Approved · Ready for Payment",
        };
      case "Paid":
        return {
          icon: CheckCircle2,
          color: "text-blue-700",
          label: "Payment Completed",
        };
      case "Rejected":
        return {
          icon: XCircle,
          color: "text-red-700",
          label: "Declined by Vendor",
        };
      default:
        return {
          icon: Clock,
          color: "text-amber-700",
          label: "Pending Vendor Approval",
        };
    }
  })();

  const StatusIcon = statusDisplay.icon;

  return (
    <div className="space-y-4">
      {/* Formatted Official Sales Quotation Sheet */}
      <article className="print-document border border-slate-200 rounded-xl bg-white overflow-hidden text-xs text-slate-800 shadow-xs">
        {/* Crisp Dark Stationery Header */}
        <div className="bg-slate-900 text-white px-4 py-3.5 space-y-2">
          <div className="border-b border-slate-700/70 pb-2 space-y-0.5">
            <div className="font-display text-[10px] font-bold tracking-wider uppercase text-slate-400">
              Official Sales Quotation
            </div>
            <div className="font-mono text-xs font-semibold text-blue-300">
              {quote.quoteId}
            </div>
          </div>
          <div>
            <div className="text-sm font-semibold text-white">
              {quote.storeName}
            </div>
            <div className="text-[11px] text-slate-300 leading-snug mt-0.5">
              {quote.storeLocationGstin}
            </div>
          </div>
        </div>

        <div className="p-4 space-y-4">
          {/* Dates & Customer Metadata */}
          <div className="space-y-2 pb-3 border-b border-slate-200">
            <div className="flex flex-wrap justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
              <span>Issued: {quote.issuedAt}</span>
              <span>
                Valid Until: {quote.validUntil} ({quote.validityDays}d)
              </span>
            </div>

            <div className="flex flex-wrap justify-between gap-2 pt-1">
              <span className="text-slate-500">Billed To</span>
              <span className="font-semibold text-slate-900 text-right">
                {quote.customerName} ·{" "}
                <span className="font-mono font-medium">
                  {quote.customerPhone}
                </span>
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-slate-500">Order Status</span>
              <span
                className={`inline-flex items-center gap-1 font-semibold ${statusDisplay.color}`}
              >
                <StatusIcon
                  className="w-3.5 h-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{statusDisplay.label}</span>
              </span>
            </div>

            {quote.approvedAt && (
              <div className="flex justify-between gap-2 text-[11px] text-slate-500 tabular-nums">
                <span>Approved At</span>
                <span>{quote.approvedAt}</span>
              </div>
            )}
            {quote.paymentRef && (
              <div className="flex justify-between gap-2 text-[11px] text-blue-700 font-medium tabular-nums">
                <span>Payment Ref</span>
                <span className="font-mono">
                  {quote.paymentRef} ({quote.paymentMethod})
                </span>
              </div>
            )}
          </div>

          {/* Itemized Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-1.5 pr-2 font-semibold">Hardware Item</th>
                  <th className="py-1.5 px-1 font-semibold text-right">Qty</th>
                  <th className="py-1.5 pl-2 font-semibold text-right">
                    Excl. GST
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {quote.items.map((it) => (
                  <tr key={it.item_id}>
                    <td className="py-2 pr-2 align-top">
                      <div className="font-semibold text-slate-900">
                        {it.model_name}
                      </div>
                      <div className="text-slate-500 mt-0.5">
                        <span className="font-mono">{it.item_id}</span> ·{" "}
                        {it.stock_status}
                      </div>
                      <div className="text-slate-500 leading-snug mt-0.5">
                        {it.specs}
                      </div>
                    </td>
                    <td className="py-2 px-1 text-right font-mono tabular-nums align-top">
                      {it.quantity}
                    </td>
                    <td className="py-2 pl-2 text-right font-mono tabular-nums font-medium text-slate-900 align-top whitespace-nowrap">
                      {formatInr(it.line_total_excl_gst)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Tax & Total Summary */}
          <div className="border-t border-slate-200 pt-3 space-y-1.5 tabular-nums">
            <div className="flex justify-between text-slate-600">
              <span>Subtotal (Before GST)</span>
              <span className="font-mono">
                {formatInr(quote.subtotalExclGst)}
              </span>
            </div>
            {quote.discountAmount > 0 && (
              <div className="flex justify-between text-emerald-700">
                <span>
                  Discount ({quote.extraDiscountPercent.toFixed(1)}%)
                </span>
                <span className="font-mono">
                  -{formatInr(quote.discountAmount)}
                </span>
              </div>
            )}
            <div className="flex justify-between text-slate-600">
              <span>Taxable Value</span>
              <span className="font-mono">
                {formatInr(quote.taxableAmountExclGst)}
              </span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>GST ({quote.gstRatePercent.toFixed(1)}%)</span>
              <span className="font-mono">{formatInr(quote.gstAmount)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold text-slate-900 pt-2 border-t border-slate-200">
              <span>Grand Total (Incl. GST)</span>
              <span className="font-mono">
                {formatInr(quote.grandTotalInclGst)}
              </span>
            </div>
          </div>

          {/* Terms */}
          <div className="border-t border-slate-100 pt-2.5 text-[11px] text-slate-500 space-y-1 leading-relaxed">
            <p>
              Line prices exclude GST; Grand Total includes{" "}
              {quote.gstRatePercent.toFixed(1)}% GST.
            </p>
            <p>
              On-Demand Advance ({quote.advancePercent.toFixed(0)}%):{" "}
              <span className="font-mono font-medium text-slate-700">
                {formatInr(quote.advanceAmount)}
              </span>{" "}
              {quote.hasOnDemand
                ? "required for special-order items."
                : "applicable if special ordering is needed."}
            </p>
          </div>
        </div>
      </article>

      {/* Document Print Action + Standalone View + Vendor-Gated Payment Controls */}
      <div className="no-print space-y-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Print / Save PDF</span>
          </button>

          <a
            href={`/api/quotes/${encodeURIComponent(quote.quoteId)}/document`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap"
          >
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Full View</span>
          </a>

          {quote.status === "Pending Approval" && (
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={checking}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${checking ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Check Approval</span>
            </button>
          )}
        </div>

        {/* Payment Gate */}
        {quote.status === "Pending Approval" && (
          <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 space-y-2.5">
            <p className="text-xs text-amber-900 leading-relaxed">
              Awaiting vendor approval. You can proceed to payment once the Store Owner approves this quotation in Admin.
            </p>
            <button
              type="button"
              disabled
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-500 bg-slate-200 rounded-lg cursor-not-allowed"
            >
              <CreditCard className="w-4 h-4" aria-hidden="true" />
              <span>Proceed to Payment (Locked)</span>
            </button>
          </div>
        )}

        {quote.status === "Rejected" && (
          <div className="rounded-xl border border-red-200 bg-red-50/80 p-3.5 space-y-2">
            <p className="text-xs text-red-800 leading-relaxed">
              This quotation was declined by the store owner. Please ask the advisor for an alternative configuration.
            </p>
            <button
              type="button"
              disabled
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-500 bg-slate-200 rounded-lg cursor-not-allowed"
            >
              <CreditCard className="w-4 h-4" aria-hidden="true" />
              <span>Payment Unavailable</span>
            </button>
          </div>
        )}

        {quote.status === "Approved" && !showPaymentForm && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/80 p-3.5 space-y-2.5">
            <p className="text-xs font-medium text-emerald-900">
              Vendor approved this order. You may now complete your payment.
            </p>
            <button
              type="button"
              onClick={() => setShowPaymentForm(true)}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors cursor-pointer"
            >
              <CreditCard className="w-4 h-4" aria-hidden="true" />
              <span>Proceed to Payment</span>
            </button>
          </div>
        )}

        {quote.status === "Approved" && showPaymentForm && (
          <form
            onSubmit={(e) => void handleConfirmPayment(e)}
            className="rounded-xl border border-slate-300 bg-slate-50 p-3.5 space-y-3"
          >
            <div className="flex items-center justify-between text-xs font-semibold text-slate-900">
              <span>Complete Payment</span>
              <span className="font-mono tabular-nums">
                {formatInr(quote.grandTotalInclGst)}
              </span>
            </div>

            <div>
              <label
                htmlFor="payment-method-select"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Payment Method
              </label>
              <select
                id="payment-method-select"
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-900 focus:border-blue-600"
              >
                <option value="UPI">UPI (GPay / PhonePe / BHIM)</option>
                <option value="Card">Credit / Debit Card</option>
                <option value="Bank Transfer">NEFT / IMPS Bank Transfer</option>
              </select>
            </div>

            {payError && (
              <p role="alert" className="text-xs text-red-600 font-medium">
                {payError}
              </p>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setShowPaymentForm(false)}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={paying}
                className="flex-1 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-400 rounded-lg transition-colors cursor-pointer"
              >
                {paying
                  ? "Processing..."
                  : `Confirm & Pay ${formatInr(quote.grandTotalInclGst)}`}
              </button>
            </div>
          </form>
        )}

        {quote.status === "Paid" && (
          <div className="rounded-xl border border-blue-200 bg-blue-50/80 p-3.5 space-y-1">
            <div className="text-xs font-semibold text-blue-900">
              Payment Confirmed
            </div>
            <p className="text-xs text-blue-800 leading-relaxed">
              Reference{" "}
              <span className="font-mono font-semibold">{quote.paymentRef}</span>{" "}
              via {quote.paymentMethod} on {quote.paidAt}.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
