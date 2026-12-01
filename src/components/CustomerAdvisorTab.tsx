import React, { useEffect, useRef, useState } from "react";
import { Download, FileText, MapPin, Send, Store } from "lucide-react";
import type { ChatTurnMessage, PublicStoreStatus } from "../shared/types.ts";
import { MarkdownView } from "./MarkdownView.tsx";

const QUICK_PROMPTS = [
  "Best coding laptop under ₹50,000",
  "Custom office PC quote",
  "SSD & RAM upgrade options",
];

interface CustomerAdvisorTabProps {
  storeStatus: PublicStoreStatus;
  onQuoteUpdated: () => Promise<void>;
  onOpenAdmin: () => void;
}

export function CustomerAdvisorTab({
  storeStatus,
  onQuoteUpdated,
  onOpenAdmin,
}: CustomerAdvisorTabProps) {
  const [messages, setMessages] = useState<ChatTurnMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  async function sendMessage(textToSend: string) {
    const trimmed = textToSend.trim();
    if (!trimmed || sending) return;

    setErrorMsg(null);
    const nextHistory = [...messages, { role: "user" as const, content: trimmed }];
    setMessages(nextHistory);
    setInput("");
    setSending(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          history: messages,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Unable to reach the AI Sales Advisor.");
      }

      setMessages([
        ...nextHistory,
        { role: "assistant", content: String(data.reply ?? "") },
      ]);
      await onQuoteUpdated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Request failed.";
      setErrorMsg(msg);
    } finally {
      setSending(false);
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
    <div className="space-y-6">
      {/* Live Store Banner */}
      <section className="bg-white border border-slate-200 rounded-xl px-6 py-5 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
            <Store className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
            <span>Authorized Hardware Showroom</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              GST {storeStatus.gstRatePercent}% applied at billing
            </span>
          </div>
          <h1 className="text-xl md:text-2xl font-bold text-slate-900 tracking-tight text-balance">
            {displayStoreName}
          </h1>
          <p className="text-sm text-slate-600 flex items-center gap-1.5">
            <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
            <span>{displayStoreLocation}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 shrink-0">
          <div className="text-left md:text-right">
            <div className="text-slate-500">Catalog Status</div>
            <div className="font-semibold text-slate-900 tabular-nums">
              {storeStatus.hasDataset
                ? `${storeStatus.itemCount} SKU(s) active`
                : "Awaiting owner upload"}
            </div>
          </div>
          {!storeStatus.hasDataset && (
            <button
              type="button"
              onClick={onOpenAdmin}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Configure in Admin
            </button>
          )}
        </div>
      </section>

      {/* Main Split: Chat Advisor (Left) + Instant Quote Download (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Chat Column */}
        <section className="lg:col-span-8 bg-white border border-slate-200 rounded-xl flex flex-col min-h-[500px]">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Customer AI Advisor
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Ask for laptops, custom PC builds, upgrades, or GST-inclusive quotes from live store stock.
              </p>
            </div>
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMessages([]);
                  setErrorMsg(null);
                }}
                className="text-xs font-medium text-slate-500 hover:text-slate-900 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Clear Chat
              </button>
            )}
          </div>

          {/* Conversation Viewport */}
          <div className="flex-1 overflow-y-auto px-5 py-5 space-y-4 max-h-[460px]">
            {messages.length === 0 ? (
              <div className="py-10 text-center max-w-lg mx-auto space-y-3">
                <h3 className="text-base font-semibold text-slate-900">
                  {storeStatus.hasDataset
                    ? "How can we help configure your system today?"
                    : "Store catalog is currently being updated"}
                </h3>
                <p className="text-sm text-slate-600 leading-relaxed">
                  {storeStatus.hasDataset
                    ? "Ask about budgets, specific components, or request a formal GST quotation. Share your name and phone number whenever you are ready to generate a downloadable quote."
                    : "The store owner has not uploaded an inventory sheet yet. You can still message the advisor or switch to Store Owner Setup to upload a .csv or .xlsx catalog."}
                </p>
              </div>
            ) : (
              messages.map((msg, idx) => (
                <div
                  key={idx}
                  className={
                    msg.role === "user"
                      ? "flex justify-end"
                      : "flex justify-start"
                  }
                >
                  <div
                    className={
                      msg.role === "user"
                        ? "max-w-[85%] rounded-xl px-4 py-3 bg-slate-900 text-white text-sm leading-relaxed"
                        : "max-w-[92%] rounded-xl px-4 py-3 bg-slate-50 border border-slate-200 text-slate-800"
                    }
                  >
                    {msg.role === "user" ? (
                      <p className="whitespace-pre-wrap">{msg.content}</p>
                    ) : (
                      <MarkdownView content={msg.content} />
                    )}
                  </div>
                </div>
              ))
            )}

            {sending && (
              <div className="flex justify-start">
                <div className="rounded-xl px-4 py-3 bg-slate-50 border border-slate-200 text-xs font-medium text-slate-500">
                  Checking live catalog & calculating pricing...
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
            <div ref={chatEndRef} />
          </div>

          {/* Quick-Prompt Suggestions & Input Composer */}
          <div className="px-5 py-4 border-t border-slate-200 bg-slate-50/60 rounded-b-xl space-y-3">
            <div className="flex flex-wrap gap-2">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={sending}
                  onClick={() => void sendMessage(prompt)}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:border-slate-300 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer"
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
                placeholder="Type your requirement, budget, or name & phone for a quote..."
                disabled={sending}
                className="flex-1 min-w-0 bg-white border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
              <button
                type="submit"
                disabled={sending || !input.trim()}
                className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Send className="w-4 h-4" aria-hidden="true" />
                <span>Send</span>
              </button>
            </form>
          </div>
        </section>

        {/* Instant Quote Download Column */}
        <aside className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 flex flex-col space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Instant Quote Download
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Official GST quotation generated for your conversation
              </p>
            </div>
            <FileText className="w-4 h-4 text-slate-400 shrink-0 mt-1" aria-hidden="true" />
          </div>

          {storeStatus.latestQuote ? (
            <div className="space-y-4">
              <div className="border border-slate-200 rounded-lg p-3.5 bg-slate-50 space-y-1.5">
                <div className="text-xs text-slate-500">
                  Quote ID · <span className="font-mono text-slate-800">{storeStatus.latestQuote.quoteId}</span>
                </div>
                <div className="text-lg font-bold text-slate-900 tabular-nums">
                  ₹{storeStatus.latestQuote.grandTotal.toLocaleString("en-IN", {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}
                  <span className="text-xs font-normal text-slate-500 ml-1.5">
                    Incl. GST
                  </span>
                </div>
                <div className="text-xs text-slate-500">
                  Issued {storeStatus.latestQuote.createdAt}
                </div>
              </div>

              <a
                href={`/api/quotes/${encodeURIComponent(storeStatus.latestQuote.quoteId)}/download`}
                download={storeStatus.latestQuote.filename}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors"
              >
                <Download className="w-4 h-4" aria-hidden="true" />
                <span>Download {storeStatus.latestQuote.filename}</span>
              </a>

              <div className="border-t border-slate-200 pt-3 max-h-[300px] overflow-y-auto">
                <MarkdownView
                  content={storeStatus.latestQuote.content}
                  compact
                />
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center border border-dashed border-slate-200 rounded-lg px-4 py-8 text-center space-y-2">
              <p className="text-sm font-medium text-slate-700">
                No quotation generated yet
              </p>
              <p className="text-xs text-slate-500 leading-relaxed">
                Select products with the advisor and share your name and phone number. Your downloadable <code className="font-mono text-slate-700">.md</code> receipt will appear here automatically.
              </p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
