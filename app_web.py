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

load_dotenv()

PRIMARY_MODEL = "gemini-3.5-flash-lite"
MAX_HISTORY_MESSAGES = 10
MAX_RESPONSE_TOKENS = 512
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

    def set_latest_quote(self, quote_info: dict[str, Any]) -> None:
        with self._lock:
            self.latest_quote = dict(quote_info)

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
        "items": items[:25],
    }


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
        writer.writerow(row_data)


def read_quotes_log() -> list[dict[str, str]]:
    if not QUOTES_LOG_PATH.exists() or QUOTES_LOG_PATH.stat().st_size == 0:
        return []
    with QUOTES_LOG_PATH.open("r", newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    rows.reverse()
    return rows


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
    )


def generate_quotation(
    customer_name: str,
    customer_phone: str,
    item_ids: list[str],
    extra_discount_percent: float = 0.0,
) -> str:
    """Generate an official Markdown quotation, log it to quotes_log.csv, and enable download."""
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

    QUOTES_DIR.mkdir(parents=True, exist_ok=True)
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
            "quote_file": str(quote_path),
        }
    )

    STORE.set_latest_quote(
        {
            "quote_id": quote_id,
            "filename": f"{quote_id}.md",
            "content": markdown,
            "grand_total": grand_total,
        }
    )
    return (
        "Quotation generated successfully.\n"
        f"Quote ID: {quote_id}\n"
        f"Customer: {clean_name} ({clean_phone})\n"
        f"Grand Total (Incl. GST): {format_inr(grand_total)}\n"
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
        "5. Ask for the customer's name and phone number before calling `generate_quotation`."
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

    client = genai.Client(api_key=api_key)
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
        <h3 style="margin-top:0;">Instant Quote Download</h3>
        <div id="quoteBox" style="font-size:13px;color:#475569;">No quotation generated yet.</div>
      </div>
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
          <h3 style="margin:0;">Quotes History (quotes_log.csv)</h3>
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

function showTab(t) {
  document.getElementById("tabCustomer").classList.toggle("hidden", t !== "customer");
  document.getElementById("tabAdmin").classList.toggle("hidden", t !== "admin");
  document.getElementById("tabBtnCust").classList.toggle("active", t === "customer");
  document.getElementById("tabBtnAdmin").classList.toggle("active", t === "admin");
  if (t === "customer") loadPublic();
}

async function loadPublic() {
  const res = await fetch("/api/public");
  const d = await res.json();
  document.getElementById("brandTitle").textContent = d.store_name || "Computer Retail AI Advisor";
  document.getElementById("storeBanner").textContent = d.store_name || "Computer Retail Storefront";
  document.getElementById("storeLoc").textContent = (d.store_location_gstin || "Location / GSTIN pending setup") + " · GST " + d.gst_rate_percent + "% · " + d.item_count + " SKU(s)";
  if (d.latest_quote) renderQuote(d.latest_quote);
}

function renderQuote(q) {
  const box = document.getElementById("quoteBox");
  if (!q) { box.textContent = "No quotation generated yet."; return; }
  box.innerHTML = "<p><strong>" + q.quote_id + "</strong> — ₹" + Number(q.grand_total).toFixed(2) + " (Incl. GST)</p>" +
    "<a href='/api/quote/" + encodeURIComponent(q.quote_id) + "' download='" + q.filename + "'><button class='primary'>Download " + q.filename + "</button></a>" +
    "<pre style='white-space:pre-wrap;background:#f8fafc;padding:10px;border-radius:8px;margin-top:12px;max-height:280px;overflow:auto;'></pre>";
  box.querySelector("pre").textContent = q.content;
}

function renderChat() {
  const log = document.getElementById("chatLog");
  log.innerHTML = "";
  for (const m of history) {
    const div = document.createElement("div");
    div.className = "msg " + m.role;
    div.textContent = m.content;
    log.appendChild(div);
  }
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
  const prev = [...history];
  history.push({ role: "user", content: msg });
  renderChat();
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: msg, history: prev })
  });
  const d = await res.json();
  history.push({ role: "assistant", content: d.reply || d.error || "Error" });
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

function renderQuotesTable(rows) {
  const tbl = document.getElementById("quotesTable");
  if (!rows || !rows.length) { tbl.innerHTML = "<tr><td>No quotes logged yet.</td></tr>"; return; }
  tbl.innerHTML = "<tr><th>Quote ID</th><th>Timestamp</th><th>Customer</th><th>Phone</th><th>Items</th><th>Grand Total</th><th>Valid Until</th></tr>" +
    rows.map(r => "<tr><td>" + r.quote_id + "</td><td>" + r.timestamp + "</td><td>" + r.customer_name + "</td><td>" + r.customer_phone + "</td><td>" + r.items + "</td><td>₹" + r.grand_total + "</td><td>" + r.valid_until + "</td></tr>").join("");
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
            self._send_json(
                HTTPStatus.OK,
                {
                    "store_name": cfg["store_name"],
                    "store_location_gstin": cfg["store_location_gstin"],
                    "gst_rate_percent": cfg["gst_rate_percent"],
                    "item_count": len(STORE.get_inventory()),
                    "latest_quote": STORE.get_latest_quote(),
                },
            )
            return

        if parsed.path.startswith("/api/quote/"):
            quote_id = unquote(parsed.path[len("/api/quote/") :])
            safe_id = "".join(ch for ch in quote_id if ch.isalnum() or ch in "-_")
            target = QUOTES_DIR / f"{safe_id}.md"
            if not safe_id or safe_id != quote_id or not target.exists():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Quote not found."})
                return
            data = target.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/markdown; charset=utf-8")
            self.send_header("Content-Disposition", f'attachment; filename="{safe_id}.md"')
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

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


if __name__ == "__main__":
    restore_latest_quote()
    server = ThreadingHTTPServer((HOST, PORT), RetailRequestHandler)
    print(f"Retail Quote AI (Gradio-Free Python Web UI) running at http://{HOST}:{PORT}")
    server.serve_forever()
