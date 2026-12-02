"""Gradio-Free Python Web App for Dataset-Driven Agentic AI Sales & Quotation Assistant.

Uses ONLY Python's built-in standard library HTTP server + `google-genai`
(and optional `openpyxl` if uploading `.xlsx` spreadsheets; `.csv` works out of the box).

Run:
    python -m pip install google-genai python-dotenv openpyxl
    # Put GEMINI_API_KEY="your-key" in a .env file or set in PowerShell:
    $env:GEMINI_API_KEY="your-gemini-api-key"
    python app_web.py
Then open http://127.0.0.1:7860 in your browser.
"""

from __future__ import annotations

import base64
import csv
import html
import io
import json
import os
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Optional
from urllib.parse import unquote, urlparse

from dotenv import load_dotenv
from google import genai
from google.genai import types

<<<<<<< HEAD
load_dotenv()

PRIMARY_MODEL = "gemini-3.5-flash-lite"
MAX_HISTORY_MESSAGES = 10
MAX_RESPONSE_TOKENS = 512
=======
MODEL_NAME = "gemini-4-hydrogen"
>>>>>>> ec000a3dcf4cab01b89c817e520fc588047f266e
ADMIN_PIN = os.environ.get("ADMIN_PIN", "1234")
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "7860"))

REQUIRED_COLUMNS = (
    "item_id",
    "category",
    "model_name",
    "specs",
    "buy_price",
    "margin_percent",
    "stock_status",
)

QUOTES_DIR = Path("quotes")
QUOTES_LOG_PATH = Path("quotes_log.csv")
QUOTES_LOG_COLUMNS = [
    "quote_id",
    "timestamp",
    "customer_name",
    "customer_phone",
    "items",
    "subtotal_before_gst",
    "discount_percent",
    "gst_rate_percent",
    "gst_amount",
    "grand_total",
    "advance_percent",
    "advance_amount",
    "valid_until",
    "status",
    "approved_at",
    "payment_ref",
    "paid_at",
    "quote_file",
]

PUBLIC_FIELDS = (
    "item_id",
    "category",
    "model_name",
    "specs",
    "selling_price",
    "stock_status",
)


class StoreState:
    """Thread-safe live store state with zero hardcoded inventory."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.inventory: list[dict[str, Any]] = []
        self.config: dict[str, Any] = {
            "store_name": "",
            "store_location_gstin": "",
            "default_margin_percent": 10.0,
            "gst_rate_percent": 18.0,
            "quote_validity_days": 3,
            "on_demand_advance_percent": 20.0,
        }
        self.latest_quote: Optional[dict[str, Any]] = None
        self.quotes_by_id: dict[str, dict[str, Any]] = {}
        self.admin_tokens: set[str] = set()

    def set_inventory(self, rows: list[dict[str, Any]]) -> None:
        with self._lock:
            self.inventory = [dict(r) for r in rows]

    def get_inventory(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self.inventory]

    def update_config(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.config["store_name"] = str(payload.get("store_name", "")).strip()
            self.config["store_location_gstin"] = str(
                payload.get("store_location_gstin", "")
            ).strip()
            self.config["default_margin_percent"] = max(
                0.0, float(payload.get("default_margin_percent", 10.0) or 0.0)
            )
            self.config["gst_rate_percent"] = max(
                0.0, float(payload.get("gst_rate_percent", 18.0) or 0.0)
            )
            self.config["quote_validity_days"] = max(
                1, int(float(payload.get("quote_validity_days", 3) or 1))
            )
            self.config["on_demand_advance_percent"] = min(
                100.0,
                max(0.0, float(payload.get("on_demand_advance_percent", 20.0) or 0.0)),
            )
            return dict(self.config)

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return dict(self.config)

    def save_quote_doc(self, quote_doc: dict[str, Any]) -> None:
        with self._lock:
            copy_doc = dict(quote_doc)
            self.quotes_by_id[copy_doc["quote_id"]] = copy_doc
            self.latest_quote = copy_doc

    def get_quote_doc(self, quote_id: str) -> Optional[dict[str, Any]]:
        with self._lock:
            doc = self.quotes_by_id.get(quote_id)
            return dict(doc) if doc else None

    def set_latest_quote(self, quote_info: dict[str, Any]) -> None:
        with self._lock:
            self.save_quote_doc(quote_info)

    def get_latest_quote(self) -> Optional[dict[str, Any]]:
        with self._lock:
            return dict(self.latest_quote) if self.latest_quote else None


STORE = StoreState()


def format_inr(amount: float) -> str:
    return f"₹{amount:,.2f}"


def compute_effective_margin(raw_margin: Any, default_margin: float) -> float:
    if raw_margin is not None and str(raw_margin).strip() != "":
        try:
            val = float(raw_margin)
            if val >= 0:
                return val
        except (TypeError, ValueError):
            pass
    return max(0.0, float(default_margin))


def calculate_selling_price(buy_price: float, effective_margin: float) -> float:
    return round(float(buy_price) * (1.0 + float(effective_margin) / 100.0), 2)


def parse_inventory_bytes(filename: str, raw_bytes: bytes) -> tuple[list[dict[str, Any]], Optional[str]]:
    ext = Path(filename).suffix.lower()
    raw_rows: list[dict[str, Any]] = []

    if ext == ".csv":
        text = raw_bytes.decode("utf-8-sig", errors="replace")
        reader = csv.DictReader(io.StringIO(text))
        if not reader.fieldnames:
            return [], "CSV file has no header row."
        raw_rows = list(reader)
    elif ext in {".xlsx", ".xls"}:
        try:
            import openpyxl  # type: ignore
        except ImportError:
            return [], (
                "openpyxl is required to read .xlsx files (pip install openpyxl), "
                "or upload a .csv file instead."
            )
        wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), data_only=True)
        ws = wb.active
        all_rows = list(ws.iter_rows(values_only=True))
        if not all_rows:
            return [], "Excel sheet is empty."
        headers = [str(h or "").strip() for h in all_rows[0]]
        for vals in all_rows[1:]:
            if all(v is None or str(v).strip() == "" for v in vals):
                continue
            row_dict = {
                headers[idx]: (vals[idx] if idx < len(vals) else "")
                for idx in range(len(headers))
                if headers[idx]
            }
            raw_rows.append(row_dict)
    else:
        return [], f"Unsupported file format '{ext}'. Please upload .csv or .xlsx."

    if not raw_rows:
        return [], "Uploaded dataset has no data rows."

    first_keys = {str(k).strip().lower() for k in raw_rows[0].keys() if k is not None}
    missing = [c for c in REQUIRED_COLUMNS if c not in first_keys]
    if missing:
        return [], f"Missing required column(s): {', '.join(missing)}"

    records: list[dict[str, Any]] = []
    for raw in raw_rows:
        norm = {str(k).strip().lower(): v for k, v in raw.items() if k is not None}
        item_id = str(norm.get("item_id") or "").strip()
        try:
            buy_price = float(norm.get("buy_price"))
        except (TypeError, ValueError):
            continue
        if not item_id or buy_price < 0:
            continue

        raw_m = norm.get("margin_percent")
        margin_val: Optional[float] = None
        if raw_m is not None and str(raw_m).strip() != "":
            try:
                m_num = float(raw_m)
                if m_num >= 0:
                    margin_val = m_num
            except (TypeError, ValueError):
                margin_val = None

        records.append(
            {
                "item_id": item_id,
                "category": str(norm.get("category") or "").strip(),
                "model_name": str(norm.get("model_name") or "").strip(),
                "specs": str(norm.get("specs") or "").strip(),
                "buy_price": buy_price,
                "margin_percent": margin_val,
                "stock_status": str(norm.get("stock_status") or "").strip(),
            }
        )

    if not records:
        return [], "No valid rows found with item_id and numeric buy_price."
    return records, None


def build_public_catalog(rows: list[dict[str, Any]], default_margin: float) -> list[dict[str, Any]]:
    public: list[dict[str, Any]] = []
    for r in rows:
        eff_margin = compute_effective_margin(r.get("margin_percent"), default_margin)
        item = {
            "item_id": r["item_id"],
            "category": r["category"],
            "model_name": r["model_name"],
            "specs": r["specs"],
            "selling_price": calculate_selling_price(r["buy_price"], eff_margin),
            "stock_status": r["stock_status"],
        }
        public.append({k: item[k] for k in PUBLIC_FIELDS})
    return public


def build_admin_preview(rows: list[dict[str, Any]], default_margin: float) -> list[dict[str, Any]]:
    preview: list[dict[str, Any]] = []
    for r in rows:
        eff_margin = compute_effective_margin(r.get("margin_percent"), default_margin)
        preview.append(
            {
                "item_id": r["item_id"],
                "category": r["category"],
                "model_name": r["model_name"],
                "specs": r["specs"],
                "buy_price": r["buy_price"],
                "margin_percent": r.get("margin_percent"),
                "effective_margin_percent": eff_margin,
                "selling_price": calculate_selling_price(r["buy_price"], eff_margin),
                "stock_status": r["stock_status"],
            }
        )
    return preview


# ---------------------------------------------------------------------------
# Agent Tools (Privacy-Safe, Zero Hardcoded Data)
# ---------------------------------------------------------------------------
def search_dataset(
    category: Optional[str] = None,
    max_budget: Optional[float] = None,
    keyword: Optional[str] = None,
) -> dict[str, Any]:
    """Search the uploaded store inventory and return matching products with public pre-GST prices."""
    rows = STORE.get_inventory()
    if not rows:
        return {
            "status": "no_dataset",
            "message": (
                "No inventory dataset is currently uploaded. Politely ask the customer "
                "to check back shortly while the store updates its catalog."
            ),
            "items": [],
        }

    cfg = STORE.get_config()
    items = build_public_catalog(rows, cfg["default_margin_percent"])

    if category and category.strip():
        cat_q = category.strip().lower()
        items = [it for it in items if cat_q in it["category"].lower()]

    if keyword and keyword.strip():
        tokens = [t for t in keyword.strip().lower().split() if t]
        items = [
            it
            for it in items
            if all(
                tok in f"{it['item_id']} {it['category']} {it['model_name']} {it['specs']}".lower()
                for tok in tokens
            )
        ]

    if max_budget is not None:
        try:
            budget_val = float(max_budget)
            items = [it for it in items if it["selling_price"] <= budget_val]
        except (TypeError, ValueError):
            pass

    items.sort(key=lambda x: x["selling_price"])
    return {
        "status": "ok",
        "price_basis": "selling_price is BEFORE GST",
        "gst_rate_percent": cfg["gst_rate_percent"],
        "count": len(items),
        "items": items,
    }


def _norm_specs(text: str) -> str:
    return " ".join("".join(ch if ch.isalnum() else " " for ch in (text or "").lower()).split())


_SPEC_STOP_WORDS = {
    "a", "an", "and", "any", "are", "available", "best", "build", "can", "catalog",
    "compatible", "compare", "cost", "custom", "do", "find", "for", "from", "generate",
    "get", "give", "have", "hello", "help", "hi", "how", "i", "in", "is", "it", "item",
    "items", "list", "looking", "me", "model", "models", "much", "my", "name", "need",
    "of", "official", "on", "option", "options", "or", "phone", "please", "price",
    "prices", "product", "products", "quote", "quotation", "recommend", "same", "search",
    "see", "select", "show", "spec", "specs", "specification", "specifications", "stock",
    "store", "tell", "that", "the", "this", "to", "under", "upgrade", "upgrades", "want",
    "what", "which", "with", "you", "your",
}


def find_same_spec_matches(
    query_text: str, seed_items: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    rows = STORE.get_inventory()
    if not rows:
        return []
    cfg = STORE.get_config()
    all_public = sorted(
        build_public_catalog(rows, cfg["default_margin_percent"]),
        key=lambda x: (x["selling_price"], x["model_name"]),
    )
    by_id: dict[str, dict[str, Any]] = {it["item_id"]: it for it in seed_items}

    seed_specs = {_norm_specs(it["specs"]) for it in seed_items if _norm_specs(it["specs"])}
    if seed_specs:
        for it in all_public:
            if _norm_specs(it["specs"]) in seed_specs:
                by_id[it["item_id"]] = it

    raw_q = (query_text or "").strip().lower()
    if raw_q:
        tokens = [
            t.strip(".,:;!?()[]{}\"'")
            for t in raw_q.replace("/", " ").replace(",", " ").split()
        ]
        tokens = [t for t in tokens if len(t) >= 2 and t not in _SPEC_STOP_WORDS]
        spec_tokens = [
            t
            for t in tokens
            if any(
                t in f"{it['category']} {it['model_name']} {it['specs']} {it['item_id']}".lower()
                for it in all_public
            )
        ]
        if spec_tokens:
            matched = [
                it
                for it in all_public
                if all(
                    t in f"{it['category']} {it['model_name']} {it['specs']} {it['item_id']}".lower()
                    for t in spec_tokens
                )
            ]
            if not matched and len(spec_tokens) > 1:
                scored = []
                for it in all_public:
                    hay = f"{it['category']} {it['model_name']} {it['specs']} {it['item_id']}".lower()
                    hits = sum(1 for t in spec_tokens if t in hay)
                    if hits > 0:
                        scored.append((hits, it))
                if scored:
                    max_hits = max(h for h, _ in scored)
                    matched = [it for h, it in scored if h >= max_hits]
            for it in matched:
                by_id[it["item_id"]] = it
            matched_specs = {_norm_specs(it["specs"]) for it in matched if _norm_specs(it["specs"])}
            for it in all_public:
                if _norm_specs(it["specs"]) in matched_specs:
                    by_id[it["item_id"]] = it

    return list(by_id.values())


def calculate_price_with_tax(
    item_ids: list[str],
    extra_discount_percent: float = 0.0,
) -> dict[str, Any]:
    """Calculate subtotal, extra discount, live GST amount, and grand total for item_ids."""
    rows = STORE.get_inventory()
    if not rows:
        return {"status": "no_dataset", "message": "No inventory dataset is currently uploaded."}
    if not item_ids:
        return {"status": "error", "message": "At least one item_id must be provided."}

    cfg = STORE.get_config()
    public_items = build_public_catalog(rows, cfg["default_margin_percent"])
    catalog_map = {it["item_id"].upper(): it for it in public_items}

    counts: dict[str, int] = {}
    missing: list[str] = []
    for raw_id in item_ids:
        norm = str(raw_id).strip().upper()
        if not norm:
            continue
        if norm not in catalog_map:
            missing.append(str(raw_id).strip())
        else:
            counts[norm] = counts.get(norm, 0) + 1

    if missing:
        return {
            "status": "invalid_items",
            "message": f"These item_id(s) were not found in the uploaded catalog: {', '.join(missing)}",
        }
    if not counts:
        return {"status": "error", "message": "No valid item_ids supplied."}

    line_items: list[dict[str, Any]] = []
    subtotal = 0.0
    for norm_id, qty in counts.items():
        it = catalog_map[norm_id]
        line_total = round(it["selling_price"] * qty, 2)
        subtotal += line_total
        line_items.append(
            {
                "item_id": it["item_id"],
                "category": it["category"],
                "model_name": it["model_name"],
                "specs": it["specs"],
                "stock_status": it["stock_status"],
                "quantity": qty,
                "unit_selling_price_excl_gst": it["selling_price"],
                "line_total_excl_gst": line_total,
            }
        )

    subtotal = round(subtotal, 2)
    discount_pct = min(100.0, max(0.0, float(extra_discount_percent or 0.0)))
    discount_amount = round(subtotal * (discount_pct / 100.0), 2)
    taxable = round(subtotal - discount_amount, 2)
    gst_rate = float(cfg["gst_rate_percent"])
    gst_amount = round(taxable * (gst_rate / 100.0), 2)
    grand_total = round(taxable + gst_amount, 2)

    return {
        "status": "ok",
        "currency": "INR",
        "items": line_items,
        "subtotal_excl_gst": subtotal,
        "extra_discount_percent": discount_pct,
        "discount_amount": discount_amount,
        "taxable_amount_excl_gst": taxable,
        "gst_rate_percent": gst_rate,
        "gst_amount": gst_amount,
        "grand_total_incl_gst": grand_total,
    }


def _append_quote_log(row_data: dict[str, Any]) -> None:
    file_exists = QUOTES_LOG_PATH.exists() and QUOTES_LOG_PATH.stat().st_size > 0
    with QUOTES_LOG_PATH.open("a", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=QUOTES_LOG_COLUMNS)
        if not file_exists:
            writer.writeheader()
        writer.writerow({k: row_data.get(k, "") for k in QUOTES_LOG_COLUMNS})


def read_quotes_log() -> list[dict[str, str]]:
    if not QUOTES_LOG_PATH.exists() or QUOTES_LOG_PATH.stat().st_size == 0:
        return []
    with QUOTES_LOG_PATH.open("r", newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    rows.reverse()
    return rows


<<<<<<< HEAD
def restore_latest_quote() -> None:
    quotes = read_quotes_log()
    if not quotes:
        return

    latest = quotes[0]
    quote_id = latest.get("quote_id", "")
    safe_id = "".join(ch for ch in quote_id if ch.isalnum() or ch in "-_")
    if not safe_id or safe_id != quote_id:
        return

    quote_path = QUOTES_DIR / f"{safe_id}.md"
    if not quote_path.is_file():
        return

    STORE.set_latest_quote(
        {
            "quote_id": quote_id,
            "filename": quote_path.name,
            "content": quote_path.read_text(encoding="utf-8"),
            "grand_total": float(latest["grand_total"]),
        }
=======
def _update_quote_log_fields(quote_id: str, updates: dict[str, str]) -> None:
    if not QUOTES_LOG_PATH.exists() or QUOTES_LOG_PATH.stat().st_size == 0:
        return
    with QUOTES_LOG_PATH.open("r", newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    changed = False
    for row in rows:
        if row.get("quote_id") == quote_id:
            for k, v in updates.items():
                row[k] = v
            changed = True
    if not changed:
        return
    with QUOTES_LOG_PATH.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=QUOTES_LOG_COLUMNS)
        writer.writeheader()
        for row in rows:
            writer.writerow({k: row.get(k, "") for k in QUOTES_LOG_COLUMNS})


def build_quote_html(doc: dict[str, Any]) -> str:
    esc = lambda v: html.escape(str(v or ""))
    rows_html = []
    for idx, it in enumerate(doc["items"], start=1):
        rows_html.append(
            f"<tr>"
            f"<td>{idx}</td>"
            f"<td><code>{esc(it['item_id'])}</code></td>"
            f"<td><strong>{esc(it['model_name'])}</strong><br><small>{esc(it['specs'])}</small></td>"
            f"<td>{esc(it['stock_status'])}</td>"
            f"<td style='text-align:right'>{it['quantity']}</td>"
            f"<td style='text-align:right'>{format_inr(float(it['unit_selling_price_excl_gst']))}</td>"
            f"<td style='text-align:right'>{format_inr(float(it['line_total_excl_gst']))}</td>"
            f"</tr>"
        )
    discount_row = (
        f"<tr><td>Extra Discount ({doc['extra_discount_percent']:.1f}%)</td>"
        f"<td style='text-align:right'>-{format_inr(float(doc['discount_amount']))}</td></tr>"
        if float(doc["discount_amount"]) > 0
        else ""
    )
    approved_line = (
        f"<div><strong>Approved At:</strong> {esc(doc['approved_at'])}</div>"
        if doc.get("approved_at")
        else ""
    )
    payment_line = (
        f"<div><strong>Payment:</strong> {esc(doc['payment_ref'])} ({esc(doc.get('payment_method', ''))}) on {esc(doc.get('paid_at', ''))}</div>"
        if doc.get("payment_ref")
        else ""
    )
    return (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'/>"
        f"<title>Quotation {esc(doc['quote_id'])}</title>"
        "<style>"
        "body{font-family:system-ui,-apple-system,sans-serif;max-width:860px;margin:28px auto;padding:0 20px;color:#0f172a;line-height:1.5}"
        ".hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f172a;padding-bottom:14px;margin-bottom:18px;gap:16px}"
        ".grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;font-size:13px}"
        "table{width:100%;border-collapse:collapse;margin-bottom:18px;font-size:13px}"
        "th,td{border-bottom:1px solid #e2e8f0;padding:8px 6px;text-align:left;vertical-align:top}"
        "th{background:#f1f5f9;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#475569}"
        ".totals{max-width:360px;margin-left:auto}.terms{border-top:1px solid #e2e8f0;padding-top:12px;font-size:12px;color:#475569}"
        "@media print{.no-print{display:none}}"
        "</style></head><body>"
        "<div class='hdr'>"
        f"<div><h1 style='margin:0;font-size:20px'>{esc(doc['store_name'])}</h1><div>{esc(doc['store_location_gstin'])}</div></div>"
        f"<div style='text-align:right;font-size:13px'><strong>OFFICIAL SALES QUOTATION</strong><br><code>{esc(doc['quote_id'])}</code><br>Issued: {esc(doc['issued_at'])}<br>Valid Until: {esc(doc['valid_until'])} ({doc['validity_days']}d)</div>"
        "</div>"
        "<div class='grid'>"
        f"<div><strong>Customer:</strong> {esc(doc['customer_name'])}<br><strong>Phone:</strong> {esc(doc['customer_phone'])}</div>"
        f"<div><strong>Order Status:</strong> {esc(doc['status'])}{approved_line}{payment_line}</div>"
        "</div>"
        "<table><thead><tr><th>#</th><th>Item ID</th><th>Model & Specs</th><th>Availability</th><th style='text-align:right'>Qty</th><th style='text-align:right'>Unit (Excl. GST)</th><th style='text-align:right'>Total (Excl. GST)</th></tr></thead>"
        f"<tbody>{''.join(rows_html)}</tbody></table>"
        "<table class='totals'>"
        f"<tr><td>Subtotal (Before GST)</td><td style='text-align:right'>{format_inr(float(doc['subtotal_excl_gst']))}</td></tr>"
        f"{discount_row}"
        f"<tr><td>Taxable Value</td><td style='text-align:right'>{format_inr(float(doc['taxable_amount_excl_gst']))}</td></tr>"
        f"<tr><td>GST ({doc['gst_rate_percent']:.1f}%)</td><td style='text-align:right'>{format_inr(float(doc['gst_amount']))}</td></tr>"
        f"<tr><td><strong>Grand Total (Incl. GST)</strong></td><td style='text-align:right'><strong>{format_inr(float(doc['grand_total_incl_gst']))}</strong></td></tr>"
        "</table>"
        "<div class='terms'>"
        f"<p>All itemized prices are before GST; Grand Total includes {doc['gst_rate_percent']:.1f}% GST. On-Demand Advance ({doc['advance_percent']:.0f}%): {format_inr(float(doc['advance_amount']))}.</p>"
        "</div></body></html>"
>>>>>>> ec000a3dcf4cab01b89c817e520fc588047f266e
    )


def generate_quotation(
    customer_name: str,
    customer_phone: str,
    item_ids: list[str],
    extra_discount_percent: float = 0.0,
) -> str:
    """Generate an official quotation document (Pending Approval), log it to quotes_log.csv, and display it in UI."""
    clean_name = (customer_name or "").strip()
    clean_phone = (customer_phone or "").strip()
    if not clean_name or not clean_phone:
        return (
            "ERROR: Both customer_name and customer_phone are required before generating "
            "a quotation. Please ask the customer for their name and phone number first."
        )

    calc = calculate_price_with_tax(item_ids=item_ids, extra_discount_percent=extra_discount_percent)
    if calc.get("status") != "ok":
        return f"ERROR: Could not generate quotation: {calc.get('message', 'Unknown error')}"

    cfg = STORE.get_config()
    now = datetime.now()
    quote_id = f"QT-{now.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:4].upper()}"
    validity_days = int(cfg["quote_validity_days"])
    valid_until = (now + timedelta(days=validity_days)).strftime("%Y-%m-%d")
    advance_pct = float(cfg["on_demand_advance_percent"])
    grand_total = float(calc["grand_total_incl_gst"])
    advance_amount = round(grand_total * (advance_pct / 100.0), 2)

    store_name = cfg["store_name"] or "Computer Retail Store"
    store_loc = cfg["store_location_gstin"] or "Not Specified"
    has_on_demand = any(
        "out" in str(it["stock_status"]).lower()
        or "demand" in str(it["stock_status"]).lower()
        or "stock" not in str(it["stock_status"]).lower()
        for it in calc["items"]
    )

    quote_doc: dict[str, Any] = {
        "quote_id": quote_id,
        "issued_at": now.strftime("%Y-%m-%d %H:%M"),
        "valid_until": valid_until,
        "validity_days": validity_days,
        "store_name": store_name,
        "store_location_gstin": store_loc,
        "customer_name": clean_name,
        "customer_phone": clean_phone,
        "items": calc["items"],
        "subtotal_excl_gst": calc["subtotal_excl_gst"],
        "extra_discount_percent": calc["extra_discount_percent"],
        "discount_amount": calc["discount_amount"],
        "taxable_amount_excl_gst": calc["taxable_amount_excl_gst"],
        "gst_rate_percent": calc["gst_rate_percent"],
        "gst_amount": calc["gst_amount"],
        "grand_total_incl_gst": grand_total,
        "advance_percent": advance_pct,
        "advance_amount": advance_amount,
        "has_on_demand": has_on_demand,
        "status": "Pending Approval",
        "approved_at": None,
        "payment_ref": None,
        "payment_method": None,
        "paid_at": None,
    }

    QUOTES_DIR.mkdir(parents=True, exist_ok=True)
<<<<<<< HEAD
    quote_path = QUOTES_DIR / f"{quote_id}.md"

    item_lines: list[str] = []
    has_on_demand = False
    for idx, it in enumerate(calc["items"], start=1):
        st = str(it["stock_status"])
        if "out" in st.lower() or "demand" in st.lower() or "stock" not in st.lower():
            has_on_demand = True
        item_lines.append(
            f"| {idx} | `{it['item_id']}` | {it['model_name']} | {it['specs']} | "
            f"{st} | {it['quantity']} | {format_inr(it['unit_selling_price_excl_gst'])} | "
            f"{format_inr(it['line_total_excl_gst'])} |"
        )

    advance_note = (
        f"- **On-Demand / Special Order Advance ({advance_pct:.0f}%):** "
        f"{format_inr(advance_amount)} required to confirm procurement."
        if has_on_demand
        else f"- **Standard On-Demand Advance Policy ({advance_pct:.0f}%):** "
        f"{format_inr(advance_amount)} applicable if any item requires special ordering."
    )
    discount_row = (
        f"| Extra Discount ({calc['extra_discount_percent']:.1f}%) | "
        f"-{format_inr(calc['discount_amount'])} |\n"
        if calc["discount_amount"] > 0
        else ""
    )

    markdown = (
        "# OFFICIAL SALES QUOTATION\n\n"
        f"**Quote ID:** `{quote_id}`  \n"
        f"**Date:** {now.strftime('%Y-%m-%d %H:%M')}  \n"
        f"**Valid Until:** {valid_until} ({validity_days} days)\n\n"
        "---\n\n"
        "### Store Details\n"
        f"- **Store Name:** {store_name}\n"
        f"- **Location / GSTIN:** {store_loc}\n\n"
        "### Customer Details\n"
        f"- **Name:** {clean_name}\n"
        f"- **Phone:** {clean_phone}\n\n"
        "---\n\n"
        "### Itemized Hardware & Component Breakdown (Prices Excl. GST)\n\n"
        "| # | Item ID | Model | Specifications | Availability | Qty | Unit Price (Excl. GST) | Line Total (Excl. GST) |\n"
        "|---:|:---|:---|:---|:---|---:|---:|---:|\n"
        + "\n".join(item_lines)
        + "\n\n"
        "### Tax & Billing Summary\n\n"
        "| Description | Amount (INR) |\n"
        "|:---|---:|\n"
        f"| Subtotal (Before GST) | {format_inr(calc['subtotal_excl_gst'])} |\n"
        f"{discount_row}"
        f"| Taxable Value (Before GST) | {format_inr(calc['taxable_amount_excl_gst'])} |\n"
        f"| GST ({calc['gst_rate_percent']:.1f}%) | {format_inr(calc['gst_amount'])} |\n"
        f"| **Grand Total (Incl. GST)** | **{format_inr(grand_total)}** |\n\n"
        "### Terms & Conditions\n"
        f"- All item prices listed in the breakdown table are **before GST**; the Grand Total includes **{calc['gst_rate_percent']:.1f}% GST**.\n"
        f"- This quotation is valid for **{validity_days} day(s)** (until **{valid_until}**), subject to stock availability.\n"
        f"{advance_note}\n"
    )
    quote_path.write_text(markdown, encoding="utf-8")
=======
    quote_path = QUOTES_DIR / f"{quote_id}.html"
    quote_path.write_text(build_quote_html(quote_doc), encoding="utf-8")
>>>>>>> ec000a3dcf4cab01b89c817e520fc588047f266e

    _append_quote_log(
        {
            "quote_id": quote_id,
            "timestamp": now.strftime("%Y-%m-%d %H:%M:%S"),
            "customer_name": clean_name,
            "customer_phone": clean_phone,
            "items": "; ".join(f"{it['item_id']} x{it['quantity']}" for it in calc["items"]),
            "subtotal_before_gst": calc["subtotal_excl_gst"],
            "discount_percent": calc["extra_discount_percent"],
            "gst_rate_percent": calc["gst_rate_percent"],
            "gst_amount": calc["gst_amount"],
            "grand_total": grand_total,
            "advance_percent": advance_pct,
            "advance_amount": advance_amount,
            "valid_until": valid_until,
            "status": "Pending Approval",
            "approved_at": "",
            "payment_ref": "",
            "paid_at": "",
            "quote_file": str(quote_path),
        }
    )

    STORE.save_quote_doc(quote_doc)
    return (
<<<<<<< HEAD
        "Quotation generated successfully.\n"
=======
        f"Quotation generated and rendered as an Official Sales Quotation Document.\n"
>>>>>>> ec000a3dcf4cab01b89c817e520fc588047f266e
        f"Quote ID: {quote_id}\n"
        f"Customer: {clean_name} ({clean_phone})\n"
        f"Grand Total (Incl. GST): {format_inr(grand_total)}\n"
        f"Status: Pending Vendor Approval (customer can proceed to payment once the Store Owner clicks Approve)\n"
        f"Valid Until: {valid_until}"
    )


def build_system_instruction() -> str:
    cfg = STORE.get_config()
    has_dataset = len(STORE.get_inventory()) > 0
    store_name = cfg["store_name"] or "our computer retail store"
    store_loc = cfg["store_location_gstin"] or "Location/GSTIN pending setup"
    catalog_note = (
        "An inventory dataset IS currently uploaded. Always call `search_dataset` before recommending or quoting any product."
        if has_dataset
        else "NO inventory dataset is uploaded yet. Politely ask the customer to check back shortly while the store updates its catalog. Do NOT invent products or prices."
    )
    return (
        f"You are a helpful, trustworthy computer retail sales advisor at {store_name} ({store_loc}).\n"
        "STRICT RULES:\n"
        "1. Strictly use ONLY items returned by `search_dataset`. Never fabricate items or prices.\n"
        f"2. {catalog_note}\n"
        "3. PRIVACY PROTECTION: Never reveal wholesale buy prices, purchase costs, or profit margins.\n"
        f"4. Always clarify whether prices are BEFORE GST or AFTER {cfg['gst_rate_percent']:.1f}% GST.\n"
        "5. Ask for the customer's name and phone number before calling `generate_quotation`.\n"
        "6. After calling `generate_quotation`, let the customer know their formatted Quotation Document is displayed on screen and awaits Store Owner approval before payment unlocks."
    )


def run_chat_turn(message: str, history: list[dict[str, str]]) -> dict[str, Any]:
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        return {"error": "GEMINI_API_KEY is not set in environment variables or .env file."}

    contents: list[types.Content] = []
    for m in history[-MAX_HISTORY_MESSAGES:]:
        text = str(m.get("content", "")).strip()
        if not text:
            continue
        role = "model" if m.get("role") == "assistant" else "user"
        contents.append(types.Content(role=role, parts=[types.Part.from_text(text=text)]))
    contents.append(types.Content(role="user", parts=[types.Part.from_text(text=message)]))

    matched_items: dict[str, dict[str, Any]] = {}

    def tracked_search_dataset(
        category: Optional[str] = None,
        max_budget: Optional[float] = None,
        keyword: Optional[str] = None,
    ) -> dict[str, Any]:
        """Search the uploaded store inventory and return matching products with public pre-GST prices."""
        res = search_dataset(category=category, max_budget=max_budget, keyword=keyword)
        for item in res.get("items", []):
            if item["item_id"] not in matched_items:
                matched_items[item["item_id"]] = item
        return res

    client = genai.Client(api_key=api_key)
<<<<<<< HEAD
    config = types.GenerateContentConfig(
        system_instruction=build_system_instruction(),
        tools=[search_dataset, calculate_price_with_tax, generate_quotation],
        temperature=0.3,
        max_output_tokens=MAX_RESPONSE_TOKENS,
    )

    for attempt in range(2):
        try:
            response = client.models.generate_content(
                model=PRIMARY_MODEL,
                contents=contents,
                config=config,
            )
            reply = (response.text or "").strip() or "I processed your request."
            return {"reply": reply, "latest_quote": STORE.get_latest_quote()}
        except Exception as exc:
            err_str = str(exc)
            is_transient = (
                "503" in err_str or "UNAVAILABLE" in err_str or "429" in err_str
            )
            if is_transient and attempt == 0:
                time.sleep(0.5)
                continue
            if is_transient:
                return {
                    "error": (
                        "AI service is temporarily experiencing high traffic. "
                        f"Please try again in a few seconds. ({exc})"
                    )
                }
            raise
=======
    response = client.models.generate_content(
        model=MODEL_NAME,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=build_system_instruction(),
            tools=[tracked_search_dataset, calculate_price_with_tax, generate_quotation],
        ),
    )
    reply = (response.text or "").strip() or "I processed your request."
    options = find_same_spec_matches(message, list(matched_items.values()))

    suggested_actions: list[str] = []
    if STORE.get_inventory():
        if options:
            suggested_actions = [
                f"Calculate GST total for {options[0]['item_id']}",
                f"Generate official quotation for {options[0]['model_name']}",
                "Compare top options side by side",
                "Show compatible SSD & RAM upgrades",
            ]
        else:
            suggested_actions = [
                "Show available laptops in catalog",
                "Show custom PC components",
                "Show SSD & RAM upgrade options",
            ]

    return {
        "reply": reply,
        "latest_quote": STORE.get_latest_quote(),
        "matched_options": options,
        "suggested_actions": suggested_actions,
    }
>>>>>>> ec000a3dcf4cab01b89c817e520fc588047f266e


HTML_PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Computer Retail AI Sales & Quotation Assistant</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; }
  header { background: #fff; border-bottom: 1px solid #e2e8f0; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
  .tabs { display: flex; gap: 8px; }
  button { cursor: pointer; border: 1px solid #cbd5e1; background: #fff; padding: 8px 14px; border-radius: 8px; font-size: 13px; font-weight: 600; }
  button.primary { background: #1d4ed8; color: #fff; border-color: #1d4ed8; }
  button.active { background: #0f172a; color: #fff; border-color: #0f172a; }
  main { max-width: 1120px; margin: 24px auto; padding: 0 16px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: 2fr 1fr; gap: 20px; }
  @media (max-width: 860px) { .grid { grid-template-columns: 1fr; } }
  .chat-log { height: 380px; overflow-y: auto; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; background: #f8fafc; margin-bottom: 12px; }
  .msg { padding: 10px 12px; border-radius: 8px; margin-bottom: 10px; white-space: pre-wrap; font-size: 14px; line-height: 1.5; }
  .msg.user { background: #0f172a; color: #fff; margin-left: 15%; }
  .msg.assistant { background: #fff; border: 1px solid #e2e8f0; margin-right: 10%; }
  input, select { width: 100%; box-sizing: border-box; padding: 9px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
  label { display: block; font-size: 12px; font-weight: 600; color: #475569; margin-bottom: 4px; }
  .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border-bottom: 1px solid #e2e8f0; padding: 8px; text-align: left; }
  th { background: #f8fafc; color: #475569; }
  .hidden { display: none; }
</style>
</head>
<body>
<header>
  <strong id="brandTitle">Computer Retail AI Advisor</strong>
  <div class="tabs">
    <button id="tabBtnCust" class="active" onclick="showTab('customer')">Customer AI Advisor</button>
    <button id="tabBtnAdmin" onclick="showTab('admin')">Store Owner Setup (Admin)</button>
  </div>
</header>
<main>
  <section id="tabCustomer">
    <div class="card">
      <h2 id="storeBanner" style="margin:0 0 6px 0;">Computer Retail Storefront</h2>
      <div id="storeLoc" style="color:#475569;font-size:14px;">Location / GSTIN pending setup</div>
    </div>
    <div class="grid">
      <div class="card">
        <div class="chat-log" id="chatLog"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
          <button onclick="sendQuick('Best coding laptop under ₹50,000')">Best coding laptop under ₹50,000</button>
          <button onclick="sendQuick('Custom office PC quote')">Custom office PC quote</button>
          <button onclick="sendQuick('SSD & RAM upgrade options')">SSD & RAM upgrade options</button>
        </div>
        <form onsubmit="event.preventDefault(); sendChat();" style="display:flex;gap:8px;">
          <input id="chatInput" placeholder="Ask about laptops, custom PCs, upgrades, or share name & phone for a quote..." />
          <button type="submit" class="primary">Send</button>
        </form>
      </div>
      <div class="card">
        <h3 style="margin-top:0;">Official Quotation Document</h3>
        <div id="quoteBox" style="font-size:13px;color:#475569;">No quotation generated yet. Share your requirements along with your name and phone number to view your formatted quotation document here.</div>
      </div>
    </div>
    <div class="card" id="catalogCard">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
        <div>
          <h3 id="catalogTitle" style="margin:0;">All Store Products (0)</h3>
          <div id="catalogSub" style="font-size:12px;color:#64748b;margin-top:2px;">Live catalog from the store dataset · All prices before GST</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button id="showAllBtn" class="hidden" onclick="clearSpecFilter()">Show All Products</button>
          <input id="catalogFilter" oninput="renderCatalog()" placeholder="Filter by spec, model, category..." style="width:240px;" />
        </div>
      </div>
      <div id="catalogGrid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;"></div>
    </div>
  </section>

  <section id="tabAdmin" class="hidden">
    <div id="pinGate" class="card" style="max-width:420px;margin:30px auto;">
      <h3 style="margin-top:0;">Admin PIN Unlock (Default: 1234)</h3>
      <form onsubmit="event.preventDefault(); unlockAdmin();" style="display:flex;flex-direction:column;gap:10px;">
        <input id="pinInput" type="password" placeholder="Enter PIN" />
        <button type="submit" class="primary">Unlock Admin</button>
        <div id="pinMsg" style="font-size:13px;color:#dc2626;"></div>
      </form>
    </div>

    <div id="adminPanel" class="hidden">
      <div class="card">
        <h3 style="margin-top:0;">Store Configuration</h3>
        <div class="row">
          <div><label>Store Name</label><input id="cfgName" /></div>
          <div><label>Store Location / GSTIN</label><input id="cfgLoc" /></div>
        </div>
        <div class="row">
          <div><label>Default Margin %</label><input id="cfgMargin" type="number" step="0.1" value="10" /></div>
          <div><label>GST Rate %</label><input id="cfgGst" type="number" step="0.1" value="18" /></div>
          <div><label>Quote Validity Days</label><input id="cfgDays" type="number" value="3" /></div>
          <div><label>On-Demand Advance %</label><input id="cfgAdv" type="number" step="0.5" value="20" /></div>
        </div>
        <button class="primary" onclick="saveConfig()">Save Store Settings</button>
        <span id="cfgMsg" style="margin-left:12px;font-size:13px;color:#15803d;"></span>
      </div>

      <div class="card">
        <h3 style="margin-top:0;">Upload Inventory (.csv or .xlsx)</h3>
        <input type="file" id="fileInput" accept=".csv,.xlsx,.xls" onchange="uploadDataset()" />
        <div id="uploadMsg" style="margin:10px 0;font-size:13px;"></div>
        <div style="overflow-x:auto;"><table id="invTable"></table></div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <h3 style="margin:0;">Quotes & Order Approvals (quotes_log.csv)</h3>
          <button onclick="refreshQuotes()">Refresh</button>
        </div>
        <div style="overflow-x:auto;margin-top:12px;"><table id="quotesTable"></table></div>
      </div>
    </div>
  </section>
</main>
<script>
let history = [];
let adminToken = "";
let currentQuote = null;
let quotePollTimer = null;

function showTab(t) {
  document.getElementById("tabCustomer").classList.toggle("hidden", t !== "customer");
  document.getElementById("tabAdmin").classList.toggle("hidden", t !== "admin");
  document.getElementById("tabBtnCust").classList.toggle("active", t === "customer");
  document.getElementById("tabBtnAdmin").classList.toggle("active", t === "admin");
  if (t === "customer") loadPublic();
}

let catalogItems = [];
let activeSpecMatches = null;
let lastSpecQuery = "";

async function loadPublic() {
  const res = await fetch("/api/public");
  const d = await res.json();
  document.getElementById("brandTitle").textContent = d.store_name || "Computer Retail AI Advisor";
  document.getElementById("storeBanner").textContent = d.store_name || "Computer Retail Storefront";
  document.getElementById("storeLoc").textContent = (d.store_location_gstin || "Location / GSTIN pending setup") + " · GST " + d.gst_rate_percent + "% · " + d.item_count + " SKU(s)";
<<<<<<< HEAD
  if (d.latest_quote) renderQuote(d.latest_quote);
=======
  catalogItems = Array.isArray(d.catalog_items) ? d.catalog_items : [];
  renderCatalog();
  renderQuote(d.latest_quote);
>>>>>>> ec000a3dcf4cab01b89c817e520fc588047f266e
}

function clearSpecFilter() {
  activeSpecMatches = null;
  lastSpecQuery = "";
  renderCatalog();
}

function renderCatalog() {
  const grid = document.getElementById("catalogGrid");
  const titleEl = document.getElementById("catalogTitle");
  const subEl = document.getElementById("catalogSub");
  const showAllBtn = document.getElementById("showAllBtn");
  const filterVal = (document.getElementById("catalogFilter").value || "").trim().toLowerCase();
  const isSpecFiltered = Array.isArray(activeSpecMatches) && activeSpecMatches.length > 0;
  const base = isSpecFiltered ? activeSpecMatches : catalogItems;
  const tokens = filterVal ? filterVal.split(/\s+/).filter(Boolean) : [];
  const list = tokens.length
    ? base.filter(it => {
        const hay = (it.item_id + " " + it.category + " " + it.model_name + " " + it.specs + " " + it.stock_status).toLowerCase();
        return tokens.every(t => hay.includes(t));
      })
    : base;

  titleEl.textContent = isSpecFiltered
    ? "Products Matching Specifications (" + list.length + ")"
    : "All Store Products (" + list.length + ")";
  subEl.textContent = isSpecFiltered
    ? "Showing all catalog items matching \"" + lastSpecQuery + "\" · Prices Excl. GST"
    : "Live catalog from the store dataset · All prices shown before GST";
  showAllBtn.classList.toggle("hidden", !isSpecFiltered);
  if (isSpecFiltered) showAllBtn.textContent = "Show All Products (" + catalogItems.length + ")";

  grid.innerHTML = "";
  if (!catalogItems.length) {
    grid.appendChild(el("div", "color:#64748b;font-size:13px;", "No catalog uploaded yet. Store owner can upload a .csv or .xlsx inventory sheet in Admin."));
    return;
  }
  if (!list.length) {
    grid.appendChild(el("div", "color:#64748b;font-size:13px;", "No products match your filter."));
    return;
  }
  list.forEach(it => {
    const card = el("div", "background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:12px;display:flex;flex-direction:column;justify-content:space-between;gap:8px;font-size:12px;");
    const top = el("div", "");
    top.append(
      el("div", "color:#64748b;margin-bottom:4px;", it.category + " · " + it.stock_status + " · " + it.item_id),
      el("div", "font-weight:700;font-size:13px;color:#0f172a;margin-bottom:4px;", it.model_name),
      el("div", "color:#475569;line-height:1.4;", it.specs)
    );
    const bot = el("div", "display:flex;justify-content:space-between;align-items:center;gap:6px;border-top:1px solid #e2e8f0;padding-top:8px;");
    bot.append(el("strong", "", fmtInr(it.selling_price) + " (Excl. GST)"));
    const btns = el("div", "display:flex;gap:6px;");
    const simBtn = el("button", "font-size:11px;padding:5px 8px;", "Similar Specs");
    simBtn.onclick = () => sendQuick("Show products with the same specifications as " + it.model_name + " (" + it.specs + ") and calculate GST for " + it.item_id);
    const qBtn = el("button", "font-size:11px;padding:5px 8px;", "Get GST Quote");
    qBtn.className = "primary";
    qBtn.onclick = () => sendQuick("Calculate GST total and prepare quotation for " + it.item_id);
    btns.append(simBtn, qBtn);
    bot.appendChild(btns);
    card.append(top, bot);
    grid.appendChild(card);
  });
}

function fmtInr(v) {
  return "₹" + Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function el(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.style.cssText = css;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function renderQuote(q) {
  currentQuote = q || null;
  if (quotePollTimer) { clearInterval(quotePollTimer); quotePollTimer = null; }
  if (q && q.status === "Pending Approval") {
    quotePollTimer = setInterval(loadPublic, 3000);
  }
  const box = document.getElementById("quoteBox");
  box.innerHTML = "";
  if (!q) {
    box.textContent = "No quotation generated yet. Share your requirements along with your name and phone number to view your formatted quotation document here.";
    return;
  }

  const doc = el("div", "border:1px solid #cbd5e1;border-radius:10px;padding:14px;background:#fff;color:#0f172a;font-size:12px;");
  const top = el("div", "border-bottom:1px solid #cbd5e1;padding-bottom:10px;margin-bottom:10px;");
  const hdrRow = el("div", "display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;");
  hdrRow.append(el("strong", "font-size:13px;", "OFFICIAL SALES QUOTATION"), el("span", "font-family:monospace;color:#475569;", q.quote_id));
  top.append(hdrRow, el("div", "font-weight:700;", q.store_name), el("div", "color:#64748b;", q.store_location_gstin));
  top.append(el("div", "color:#475569;margin-top:4px;font-size:11px;", "Issued: " + q.issued_at + " · Valid Until: " + q.valid_until + " (" + q.validity_days + "d)"));
  doc.appendChild(top);

  const meta = el("div", "border-bottom:1px solid #e2e8f0;padding-bottom:8px;margin-bottom:10px;");
  meta.append(el("div", "margin-bottom:4px;", "Customer: " + q.customer_name + " · " + q.customer_phone));
  const statusColor = q.status === "Approved" ? "#15803d" : q.status === "Paid" ? "#1d4ed8" : q.status === "Rejected" ? "#b91c1c" : "#b45309";
  const statusText = q.status === "Approved" ? "Vendor Approved · Ready for Payment" : q.status === "Paid" ? "Payment Completed" : q.status === "Rejected" ? "Declined by Vendor" : "Pending Vendor Approval";
  meta.append(el("div", "font-weight:700;color:" + statusColor + ";", "Order Status: " + statusText));
  if (q.approved_at) meta.append(el("div", "color:#64748b;font-size:11px;", "Approved At: " + q.approved_at));
  if (q.payment_ref) meta.append(el("div", "color:#1d4ed8;font-size:11px;", "Payment Ref: " + q.payment_ref + " (" + (q.payment_method || "") + ")"));
  doc.appendChild(meta);

  const tbl = el("table", "width:100%;border-collapse:collapse;margin-bottom:10px;font-size:11px;");
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  ["Item", "Qty", "Excl. GST"].forEach((h, i) => hr.appendChild(el("th", i > 0 ? "text-align:right;" : "", h)));
  thead.appendChild(hr);
  tbl.appendChild(thead);
  const tbody = document.createElement("tbody");
  (q.items || []).forEach(it => {
    const tr = document.createElement("tr");
    const td1 = document.createElement("td");
    td1.append(el("div", "font-weight:700;", it.model_name), el("div", "color:#64748b;", it.item_id + " · " + it.stock_status + " · " + it.specs));
    const td2 = el("td", "text-align:right;", it.quantity);
    const td3 = el("td", "text-align:right;white-space:nowrap;", fmtInr(it.line_total_excl_gst));
    tr.append(td1, td2, td3);
    tbody.appendChild(tr);
  });
  tbl.appendChild(tbody);
  doc.appendChild(tbl);

  const totals = el("div", "border-top:1px solid #e2e8f0;padding-top:8px;");
  const addTot = (label, val, bold) => {
    const r = el("div", "display:flex;justify-content:space-between;margin-bottom:3px;" + (bold ? "font-weight:700;font-size:13px;border-top:1px solid #e2e8f0;padding-top:5px;margin-top:4px;" : "color:#475569;"));
    r.append(el("span", "", label), el("span", "", val));
    totals.appendChild(r);
  };
  addTot("Subtotal (Before GST)", fmtInr(q.subtotal_excl_gst));
  if (Number(q.discount_amount) > 0) addTot("Discount (" + Number(q.extra_discount_percent).toFixed(1) + "%)", "-" + fmtInr(q.discount_amount));
  addTot("Taxable Value", fmtInr(q.taxable_amount_excl_gst));
  addTot("GST (" + Number(q.gst_rate_percent).toFixed(1) + "%)", fmtInr(q.gst_amount));
  addTot("Grand Total (Incl. GST)", fmtInr(q.grand_total_incl_gst), true);
  doc.appendChild(totals);
  doc.appendChild(el("div", "margin-top:8px;color:#64748b;font-size:11px;", "On-Demand Advance (" + Number(q.advance_percent).toFixed(0) + "%): " + fmtInr(q.advance_amount) + ". All item prices are before GST."));
  box.appendChild(doc);

  const actions = el("div", "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;");
  const printBtn = el("button", "", "Print / Save PDF");
  printBtn.onclick = () => window.print();
  actions.appendChild(printBtn);
  const openDoc = el("a", "", "");
  openDoc.href = "/api/quote-doc/" + encodeURIComponent(q.quote_id);
  openDoc.target = "_blank";
  openDoc.rel = "noopener noreferrer";
  openDoc.appendChild(el("button", "", "Open Full Document"));
  actions.appendChild(openDoc);
  if (q.status === "Pending Approval") {
    const chkBtn = el("button", "", "Check Approval");
    chkBtn.onclick = () => loadPublic();
    actions.appendChild(chkBtn);
  }
  box.appendChild(actions);

  const gate = el("div", "margin-top:10px;padding:10px;border-radius:8px;border:1px solid #e2e8f0;background:#f8fafc;");
  if (q.status === "Pending Approval") {
    gate.appendChild(el("div", "color:#92400e;margin-bottom:8px;font-size:12px;", "Awaiting vendor approval. Payment unlocks once the Store Owner approves this order in Admin."));
    const locked = el("button", "width:100%;background:#e2e8f0;color:#64748b;cursor:not-allowed;", "Proceed to Payment (Locked)");
    locked.disabled = true;
    gate.appendChild(locked);
  } else if (q.status === "Rejected") {
    gate.appendChild(el("div", "color:#b91c1c;margin-bottom:8px;font-size:12px;", "Declined by vendor. Ask the AI advisor for another configuration."));
    const locked = el("button", "width:100%;background:#e2e8f0;color:#64748b;cursor:not-allowed;", "Payment Unavailable");
    locked.disabled = true;
    gate.appendChild(locked);
  } else if (q.status === "Approved") {
    gate.appendChild(el("div", "color:#15803d;font-weight:700;margin-bottom:8px;font-size:12px;", "Vendor approved this order. Select payment method to complete checkout:"));
    const sel = document.createElement("select");
    sel.id = "payMethodSelect";
    sel.style.marginBottom = "8px";
    ["UPI", "Card", "Bank Transfer"].forEach(m => {
      const opt = document.createElement("option");
      opt.value = m;
      opt.textContent = m;
      sel.appendChild(opt);
    });
    const payMsg = el("div", "color:#dc2626;font-size:12px;margin-bottom:6px;");
    const payBtn = el("button", "width:100%;", "Proceed to Payment · " + fmtInr(q.grand_total_incl_gst));
    payBtn.className = "primary";
    payBtn.onclick = async () => {
      payMsg.textContent = "";
      payBtn.disabled = true;
      const r = await fetch("/api/quotes/" + encodeURIComponent(q.quote_id) + "/pay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payment_method: sel.value })
      });
      const d = await r.json();
      if (!r.ok) { payMsg.textContent = d.error || "Payment failed."; payBtn.disabled = false; return; }
      renderQuote(d.quote);
    };
    gate.append(sel, payMsg, payBtn);
  } else if (q.status === "Paid") {
    gate.appendChild(el("div", "color:#1d4ed8;font-weight:700;font-size:12px;", "Payment Confirmed · Ref " + q.payment_ref + " (" + q.payment_method + ")"));
  }
  box.appendChild(gate);
}

function renderChat() {
  const log = document.getElementById("chatLog");
  log.innerHTML = "";
  history.forEach((m, idx) => {
    const div = document.createElement("div");
    div.className = "msg " + m.role;
    div.textContent = m.content;
    log.appendChild(div);

    if (m.role === "assistant" && Array.isArray(m.options) && m.options.length) {
      const optWrap = document.createElement("div");
      optWrap.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin-bottom:10px;";
      for (const opt of m.options) {
        const card = document.createElement("div");
        card.style.cssText = "background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font-size:12px;";
        const meta = document.createElement("div");
        meta.style.cssText = "color:#64748b;margin-bottom:4px;";
        meta.textContent = opt.category + " · " + opt.stock_status + " · " + opt.item_id;
        const title = document.createElement("div");
        title.style.cssText = "font-weight:700;color:#0f172a;margin-bottom:4px;";
        title.textContent = opt.model_name;
        const specs = document.createElement("div");
        specs.style.cssText = "color:#475569;margin-bottom:8px;";
        specs.textContent = opt.specs;
        const foot = document.createElement("div");
        foot.style.cssText = "display:flex;justify-content:space-between;align-items:center;";
        const price = document.createElement("strong");
        price.textContent = "₹" + Number(opt.selling_price).toLocaleString("en-IN") + " (Excl. GST)";
        const btn = document.createElement("button");
        btn.textContent = "Get GST Quote";
        btn.onclick = () => sendQuick("Calculate GST total and prepare quotation for " + opt.item_id);
        foot.append(price, btn);
        card.append(meta, title, specs, foot);
        optWrap.appendChild(card);
      }
      log.appendChild(optWrap);
    }

    if (m.role === "assistant" && idx === history.length - 1 && Array.isArray(m.actions) && m.actions.length) {
      const actWrap = document.createElement("div");
      actWrap.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;";
      for (const act of m.actions) {
        const btn = document.createElement("button");
        btn.textContent = act;
        btn.style.cssText = "font-size:12px;border-color:#93c5fd;background:#eff6ff;color:#1d4ed8;";
        btn.onclick = () => sendQuick(act);
        actWrap.appendChild(btn);
      }
      log.appendChild(actWrap);
    }
  });
  log.scrollTop = log.scrollHeight;
}

async function sendQuick(txt) {
  document.getElementById("chatInput").value = txt;
  await sendChat();
}

async function sendChat() {
  const inp = document.getElementById("chatInput");
  const msg = inp.value.trim();
  if (!msg) return;
  inp.value = "";
  const prev = history.map(m => ({ role: m.role, content: m.content }));
  history.push({ role: "user", content: msg });
  renderChat();
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: msg, history: prev })
  });
  const d = await res.json();
  const matched = d.matched_options || [];
  history.push({
    role: "assistant",
    content: d.reply || d.error || "Error",
    options: matched,
    actions: d.suggested_actions || []
  });
  if (matched.length) {
    activeSpecMatches = matched;
    lastSpecQuery = msg;
    renderCatalog();
  }
  renderChat();
  if (d.latest_quote) renderQuote(d.latest_quote);
}

async function unlockAdmin() {
  const pin = document.getElementById("pinInput").value;
  const res = await fetch("/api/admin/unlock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin })
  });
  const d = await res.json();
  if (!res.ok) { document.getElementById("pinMsg").textContent = d.error; return; }
  adminToken = d.token;
  document.getElementById("pinGate").classList.add("hidden");
  document.getElementById("adminPanel").classList.remove("hidden");
  await loadAdminState();
}

async function loadAdminState() {
  const res = await fetch("/api/admin/state", { headers: { "x-admin-token": adminToken } });
  const d = await res.json();
  document.getElementById("cfgName").value = d.config.store_name;
  document.getElementById("cfgLoc").value = d.config.store_location_gstin;
  document.getElementById("cfgMargin").value = d.config.default_margin_percent;
  document.getElementById("cfgGst").value = d.config.gst_rate_percent;
  document.getElementById("cfgDays").value = d.config.quote_validity_days;
  document.getElementById("cfgAdv").value = d.config.on_demand_advance_percent;
  renderInvTable(d.inventory);
  renderQuotesTable(d.quotes);
}

async function saveConfig() {
  const res = await fetch("/api/admin/config", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-token": adminToken },
    body: JSON.stringify({
      store_name: document.getElementById("cfgName").value,
      store_location_gstin: document.getElementById("cfgLoc").value,
      default_margin_percent: document.getElementById("cfgMargin").value,
      gst_rate_percent: document.getElementById("cfgGst").value,
      quote_validity_days: document.getElementById("cfgDays").value,
      on_demand_advance_percent: document.getElementById("cfgAdv").value
    })
  });
  const d = await res.json();
  document.getElementById("cfgMsg").textContent = "Settings saved.";
  renderInvTable(d.inventory);
  loadPublic();
}

function uploadDataset() {
  const file = document.getElementById("fileInput").files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const base64 = reader.result.split(",")[1];
    const res = await fetch("/api/admin/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-token": adminToken },
      body: JSON.stringify({ filename: file.name, content_base64: base64 })
    });
    const d = await res.json();
    document.getElementById("uploadMsg").textContent = res.ok ? d.message : d.error;
    if (res.ok) { renderInvTable(d.inventory); loadPublic(); }
  };
  reader.readAsDataURL(file);
}

async function refreshQuotes() {
  const res = await fetch("/api/admin/quotes", { headers: { "x-admin-token": adminToken } });
  const d = await res.json();
  renderQuotesTable(d.quotes);
}

function renderInvTable(rows) {
  const tbl = document.getElementById("invTable");
  if (!rows || !rows.length) { tbl.innerHTML = "<tr><td>No inventory uploaded yet.</td></tr>"; return; }
  tbl.innerHTML = "<tr><th>ID</th><th>Category</th><th>Model</th><th>Specs</th><th>Buy Price</th><th>Margin %</th><th>Selling Price (Excl GST)</th><th>Stock</th></tr>" +
    rows.map(r => "<tr><td>" + r.item_id + "</td><td>" + r.category + "</td><td>" + r.model_name + "</td><td>" + r.specs + "</td><td>₹" + r.buy_price + "</td><td>" + r.effective_margin_percent + "%</td><td><strong>₹" + r.selling_price + "</strong></td><td>" + r.stock_status + "</td></tr>").join("");
}

async function decideQuote(quoteId, action) {
  const res = await fetch("/api/admin/quotes/" + encodeURIComponent(quoteId) + "/" + action, {
    method: "POST",
    headers: { "x-admin-token": adminToken }
  });
  if (res.ok) { await refreshQuotes(); loadPublic(); }
}

function renderQuotesTable(rows) {
  const tbl = document.getElementById("quotesTable");
  tbl.innerHTML = "";
  if (!rows || !rows.length) {
    const tr = document.createElement("tr");
    tr.appendChild(el("td", "", "No quotes logged yet."));
    tbl.appendChild(tr);
    return;
  }
  const hr = document.createElement("tr");
  ["Quote ID", "Customer", "Items", "Grand Total", "Valid Until", "Order Status", "Action"].forEach(h => hr.appendChild(el("th", "", h)));
  tbl.appendChild(hr);
  rows.forEach(r => {
    const tr = document.createElement("tr");
    const status = r.status || "Pending Approval";
    tr.append(
      el("td", "font-family:monospace;", r.quote_id),
      el("td", "", r.customer_name + " (" + r.customer_phone + ")"),
      el("td", "", r.items),
      el("td", "", "₹" + r.grand_total),
      el("td", "", r.valid_until),
      el("td", "font-weight:600;", status + (r.payment_ref ? " · " + r.payment_ref : ""))
    );
    const actTd = document.createElement("td");
    const docLink = document.createElement("a");
    docLink.href = "/api/quote-doc/" + encodeURIComponent(r.quote_id);
    docLink.target = "_blank";
    docLink.rel = "noopener noreferrer";
    docLink.textContent = "Document";
    docLink.style.marginRight = "8px";
    actTd.appendChild(docLink);
    if (status === "Pending Approval") {
      const appBtn = el("button", "background:#15803d;color:#fff;border-color:#15803d;margin-right:6px;", "Approve Order");
      appBtn.onclick = () => decideQuote(r.quote_id, "approve");
      const rejBtn = el("button", "color:#b91c1c;border-color:#fca5a5;", "Decline");
      rejBtn.onclick = () => decideQuote(r.quote_id, "reject");
      actTd.append(appBtn, rejBtn);
    }
    tr.appendChild(actTd);
    tbl.appendChild(tr);
  });
}

loadPublic();
</script>
</body>
</html>
"""


class RetailRequestHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def _is_admin(self) -> bool:
        token = self.headers.get("x-admin-token", "").strip()
        return bool(token and token in STORE.admin_tokens)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/":
            body = HTML_PAGE.encode("utf-8")
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if parsed.path == "/api/public":
            cfg = STORE.get_config()
            inv = STORE.get_inventory()
            catalog_items = sorted(
                build_public_catalog(inv, cfg["default_margin_percent"]),
                key=lambda x: (x["selling_price"], x["model_name"]),
            )
            self._send_json(
                HTTPStatus.OK,
                {
                    "store_name": cfg["store_name"],
                    "store_location_gstin": cfg["store_location_gstin"],
                    "gst_rate_percent": cfg["gst_rate_percent"],
                    "item_count": len(inv),
                    "catalog_items": catalog_items,
                    "latest_quote": STORE.get_latest_quote(),
                },
            )
            return

        if parsed.path.startswith("/api/quote-doc/"):
            quote_id = unquote(parsed.path[len("/api/quote-doc/") :])
            safe_id = "".join(ch for ch in quote_id if ch.isalnum() or ch in "-_")
            target = QUOTES_DIR / f"{safe_id}.html"
            if not safe_id or safe_id != quote_id or not target.exists():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Quotation document not found."})
                return
            data = target.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if parsed.path == "/api/admin/state":
            if not self._is_admin():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            cfg = STORE.get_config()
            self._send_json(
                HTTPStatus.OK,
                {
                    "config": cfg,
                    "inventory": build_admin_preview(
                        STORE.get_inventory(), cfg["default_margin_percent"]
                    ),
                    "quotes": read_quotes_log(),
                },
            )
            return

        if parsed.path == "/api/admin/quotes":
            if not self._is_admin():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            self._send_json(HTTPStatus.OK, {"quotes": read_quotes_log()})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        body = self._read_json_body()

        if parsed.path == "/api/chat":
            msg = str(body.get("message", "")).strip()
            hist = body.get("history") or []
            if not msg:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Message required."})
                return
            try:
                out = run_chat_turn(msg, hist)
                status = HTTPStatus.SERVICE_UNAVAILABLE if "error" in out else HTTPStatus.OK
                self._send_json(status, out)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_GATEWAY, {"error": str(exc)})
            return

        if parsed.path == "/api/admin/unlock":
            if str(body.get("pin", "")).strip() != ADMIN_PIN:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid PIN."})
                return
            token = secrets.token_hex(24)
            STORE.admin_tokens.add(token)
            self._send_json(HTTPStatus.OK, {"unlocked": True, "token": token})
            return

        if parsed.path == "/api/admin/config":
            if not self._is_admin():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            cfg = STORE.update_config(body)
            self._send_json(
                HTTPStatus.OK,
                {
                    "config": cfg,
                    "inventory": build_admin_preview(
                        STORE.get_inventory(), cfg["default_margin_percent"]
                    ),
                },
            )
            return

        if parsed.path == "/api/admin/upload":
            if not self._is_admin():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            filename = str(body.get("filename", "dataset.csv"))
            b64 = str(body.get("content_base64", ""))
            try:
                raw_bytes = base64.b64decode(b64)
            except Exception:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid base64 payload."})
                return
            rows, err = parse_inventory_bytes(filename, raw_bytes)
            if err:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": err})
                return
            STORE.set_inventory(rows)
            cfg = STORE.get_config()
            self._send_json(
                HTTPStatus.OK,
                {
                    "message": f"Loaded {len(rows)} item(s) from {filename}.",
                    "inventory": build_admin_preview(rows, cfg["default_margin_percent"]),
                },
            )
            return

        if parsed.path.startswith("/api/quotes/") and parsed.path.endswith("/pay"):
            quote_id = unquote(parsed.path[len("/api/quotes/") : -len("/pay")])
            doc = STORE.get_quote_doc(quote_id)
            if not doc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Quotation not found."})
                return
            if doc.get("status") != "Approved":
                self._send_json(
                    HTTPStatus.FORBIDDEN,
                    {"error": f"Payment is locked until the vendor approves this order (current status: {doc.get('status')})."},
                )
                return
            method = str(body.get("payment_method", "UPI")).strip() or "UPI"
            if method not in {"UPI", "Card", "Bank Transfer"}:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid payment method."})
                return
            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            pay_ref = f"PAY-{uuid.uuid4().hex[:8].upper()}"
            doc["status"] = "Paid"
            doc["payment_ref"] = pay_ref
            doc["payment_method"] = method
            doc["paid_at"] = now_str
            STORE.save_quote_doc(doc)
            QUOTES_DIR.mkdir(parents=True, exist_ok=True)
            (QUOTES_DIR / f"{quote_id}.html").write_text(build_quote_html(doc), encoding="utf-8")
            _update_quote_log_fields(quote_id, {"status": "Paid", "payment_ref": pay_ref, "paid_at": now_str})
            self._send_json(HTTPStatus.OK, {"quote": doc})
            return

        if parsed.path.startswith("/api/admin/quotes/") and (
            parsed.path.endswith("/approve") or parsed.path.endswith("/reject")
        ):
            if not self._is_admin():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Unauthorized"})
                return
            is_approve = parsed.path.endswith("/approve")
            suffix = "/approve" if is_approve else "/reject"
            quote_id = unquote(parsed.path[len("/api/admin/quotes/") : -len(suffix)])
            doc = STORE.get_quote_doc(quote_id)
            if not doc:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Quotation not found."})
                return
            if is_approve:
                if doc.get("status") == "Paid":
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Order is already paid."})
                    return
                now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                doc["status"] = "Approved"
                doc["approved_at"] = now_str
                _update_quote_log_fields(quote_id, {"status": "Approved", "approved_at": now_str})
            else:
                if doc.get("status") == "Paid":
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Cannot decline a paid order."})
                    return
                doc["status"] = "Rejected"
                _update_quote_log_fields(quote_id, {"status": "Rejected"})
            STORE.save_quote_doc(doc)
            QUOTES_DIR.mkdir(parents=True, exist_ok=True)
            (QUOTES_DIR / f"{quote_id}.html").write_text(build_quote_html(doc), encoding="utf-8")
            self._send_json(HTTPStatus.OK, {"quote": doc, "quotes": read_quotes_log()})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


if __name__ == "__main__":
    restore_latest_quote()
    server = ThreadingHTTPServer((HOST, PORT), RetailRequestHandler)
    print(f"Retail Quote AI (Gradio-Free Python Web UI) running at http://{HOST}:{PORT}")
    server.serve_forever()
