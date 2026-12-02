"""Dataset-Driven Agentic AI Sales & Quotation Assistant for Indian Computer Retail.

Dual-interface Gradio Web UI:
1. Customer AI Advisor (Public Interface)
2. Store Owner Setup (PIN-Protected Admin Interface)

Privacy Guarantee:
- Zero hardcoded products, prices, or sample inventory.
- `buy_price` and `margin_percent` are strictly restricted to the Admin panel and
  internal pricing math; they are never exposed to the AI tool outputs, customer
  chat, `quotes_log.csv`, or generated Markdown quotations.
"""

from __future__ import annotations

import csv
import inspect
import os
import threading
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Optional

import gradio as gr
import pandas as pd
from google import genai
from google.genai import types
from dotenv import load_dotenv

load_dotenv()

# ---------------------------------------------------------------------------
# Configuration & Constants
# ---------------------------------------------------------------------------
MODEL_NAME = "gemini-4-hydrogen"
FALLBACK_MODEL = "gemini-3.1-flash-lite"
ADMIN_PIN = os.environ.get("ADMIN_PIN", "1234")

REQUIRED_COLUMNS = {
    "item_id",
    "category",
    "model_name",
    "specs",
    "buy_price",
    "margin_percent",
}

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


# ---------------------------------------------------------------------------
# Thread-Safe Shared Store State (Zero Hardcoded Inventory)
# ---------------------------------------------------------------------------
class StoreState:
    """Holds live store configuration, uploaded inventory, and latest quote."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.inventory_df: Optional[pd.DataFrame] = None
        self.config: dict[str, Any] = {
            "store_name": "",
            "store_location_gstin": "",
            "default_margin_percent": 10.0,
            "gst_rate_percent": 18.0,
            "quote_validity_days": 3,
            "on_demand_advance_percent": 20.0,
        }
        self.latest_quote_path: Optional[str] = None

    def set_inventory(self, df: pd.DataFrame) -> None:
        with self._lock:
            self.inventory_df = df.copy()

    def get_inventory(self) -> Optional[pd.DataFrame]:
        with self._lock:
            return None if self.inventory_df is None else self.inventory_df.copy()

    def update_config(
        self,
        store_name: str,
        store_location_gstin: str,
        default_margin_percent: float,
        gst_rate_percent: float,
        quote_validity_days: float,
        on_demand_advance_percent: float,
    ) -> dict[str, Any]:
        with self._lock:
            self.config["store_name"] = (store_name or "").strip()
            self.config["store_location_gstin"] = (store_location_gstin or "").strip()
            self.config["default_margin_percent"] = max(0.0, float(default_margin_percent or 0.0))
            self.config["gst_rate_percent"] = max(0.0, float(gst_rate_percent or 0.0))
            self.config["quote_validity_days"] = max(1, int(quote_validity_days or 1))
            self.config["on_demand_advance_percent"] = min(
                100.0, max(0.0, float(on_demand_advance_percent or 0.0))
            )
            return dict(self.config)

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return dict(self.config)

    def set_latest_quote(self, file_path: str) -> None:
        with self._lock:
            self.latest_quote_path = file_path

    def get_latest_quote(self) -> Optional[str]:
        with self._lock:
            return self.latest_quote_path


STORE = StoreState()


# ---------------------------------------------------------------------------
# Pure Pricing & Formatting Helpers
# ---------------------------------------------------------------------------
def format_inr(amount: float) -> str:
    """Format a numeric amount in Indian Rupee notation."""
    return f"₹{amount:,.2f}"


def compute_effective_margin(raw_margin: Any, default_margin: float) -> float:
    """Use row margin_percent when provided and numeric, else live default margin."""
    if raw_margin is not None and not pd.isna(raw_margin):
        try:
            val = float(raw_margin)
            if val >= 0:
                return val
        except (TypeError, ValueError):
            pass
    return float(default_margin)


def calculate_selling_price(buy_price: float, effective_margin: float) -> float:
    """Compute customer-facing pre-GST selling price."""
    return round(float(buy_price) * (1.0 + float(effective_margin) / 100.0), 2)


def build_public_catalog_rows(
    df: Optional[pd.DataFrame], default_margin: float
) -> list[dict[str, Any]]:
    """Convert raw inventory DataFrame to public-only item dicts (no buy_price/margin)."""
    if df is None or df.empty:
        return []

    public_rows: list[dict[str, Any]] = []
    for _, row in df.iterrows():
        eff_margin = compute_effective_margin(row.get("margin_percent"), default_margin)
        selling_price = calculate_selling_price(float(row["buy_price"]), eff_margin)
        item = {
            "item_id": str(row["item_id"]).strip(),
            "category": str(row["category"]).strip(),
            "model_name": str(row["model_name"]).strip(),
            "specs": str(row["specs"]).strip(),
            "selling_price": selling_price,
            "stock_status": str(row["stock_status"]).strip(),
        }
        # Defensive check: ensure only public keys exist
        public_rows.append({k: item[k] for k in PUBLIC_FIELDS})
    return public_rows


def render_customer_header() -> str:
    """Render live Store Name and Store Location for the Customer Tab header."""
    cfg = STORE.get_config()
    store_name = cfg["store_name"] or "Computer Retail Store (Awaiting Store Setup)"
    store_loc = cfg["store_location_gstin"] or "Location & GSTIN not configured yet"
    has_data = STORE.get_inventory() is not None and not STORE.get_inventory().empty
    catalog_note = (
        f"Live Catalog Active · GST {cfg['gst_rate_percent']:.0f}% applied at billing"
        if has_data
        else "Catalog update in progress · Store Owner has not uploaded inventory yet"
    )
    return (
        f"## {store_name}\n"
        f"**Location / GSTIN:** {store_loc}  \n"
        f"*{catalog_note}*"
    )


# ---------------------------------------------------------------------------
# Agent Tools (Exposed to Gemini 2.5 Flash via Automatic Function Calling)
# ---------------------------------------------------------------------------
def search_dataset(
    category: Optional[str] = None,
    max_budget: Optional[float] = None,
    keyword: Optional[str] = None,
) -> dict[str, Any]:
    """Search the uploaded store inventory and return matching products with public prices.

    Args:
        category: Optional product category filter (e.g., 'Laptop', 'SSD', 'RAM', 'Desktop').
        max_budget: Optional maximum selling price (pre-GST, in INR) per item.
        keyword: Optional keyword to match across item_id, category, model_name, or specs.

    Returns:
        Dictionary containing status, price_basis, count, and public item records
        (item_id, category, model_name, specs, selling_price, stock_status).
    """
    df = STORE.get_inventory()
    if df is None or df.empty:
        return {
            "status": "no_dataset",
            "message": (
                "No inventory dataset is currently uploaded. Politely ask the "
                "customer to check back shortly while the store updates its catalog."
            ),
            "items": [],
        }

    cfg = STORE.get_config()
    items = build_public_catalog_rows(df, cfg["default_margin_percent"])

    if category and category.strip():
        cat_q = category.strip().lower()
        items = [it for it in items if cat_q in it["category"].lower()]

    if keyword and keyword.strip():
        kw_q = keyword.strip().lower()
        tokens = [t for t in kw_q.split() if t]
        filtered: list[dict[str, Any]] = []
        for it in items:
            haystack = (
                f"{it['item_id']} {it['category']} {it['model_name']} {it['specs']}"
            ).lower()
            if all(tok in haystack for tok in tokens):
                filtered.append(it)
        items = filtered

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
    """Calculate subtotal, discount, live GST amount, and grand total for selected item_ids.

    Args:
        item_ids: List of item_id strings from the uploaded catalog (repeat an ID for multiple units).
        extra_discount_percent: Optional extra discount percentage (0 to 100) applied before GST.

    Returns:
        Dictionary with itemized public breakdown, discount, GST amount, and grand total.
    """
    df = STORE.get_inventory()
    if df is None or df.empty:
        return {
            "status": "no_dataset",
            "message": "No inventory dataset is currently uploaded.",
        }

    if not item_ids:
        return {
            "status": "error",
            "message": "At least one item_id must be provided.",
        }

    cfg = STORE.get_config()
    public_items = build_public_catalog_rows(df, cfg["default_margin_percent"])
    catalog_map = {it["item_id"].upper(): it for it in public_items}

    counts: dict[str, int] = {}
    missing_ids: list[str] = []
    for raw_id in item_ids:
        norm_id = str(raw_id).strip().upper()
        if not norm_id:
            continue
        if norm_id not in catalog_map:
            missing_ids.append(str(raw_id).strip())
        else:
            counts[norm_id] = counts.get(norm_id, 0) + 1

    if missing_ids:
        return {
            "status": "invalid_items",
            "message": f"These item_id(s) were not found in the uploaded catalog: {', '.join(missing_ids)}",
        }

    if not counts:
        return {"status": "error", "message": "No valid item_ids supplied."}

    line_items: list[dict[str, Any]] = []
    subtotal_before_discount = 0.0
    for norm_id, qty in counts.items():
        it = catalog_map[norm_id]
        line_total = round(it["selling_price"] * qty, 2)
        subtotal_before_discount += line_total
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

    subtotal_before_discount = round(subtotal_before_discount, 2)
    discount_pct = min(100.0, max(0.0, float(extra_discount_percent or 0.0)))
    discount_amount = round(subtotal_before_discount * (discount_pct / 100.0), 2)
    taxable_amount = round(subtotal_before_discount - discount_amount, 2)

    gst_rate = float(cfg["gst_rate_percent"])
    gst_amount = round(taxable_amount * (gst_rate / 100.0), 2)
    grand_total = round(taxable_amount + gst_amount, 2)

    return {
        "status": "ok",
        "currency": "INR",
        "items": line_items,
        "subtotal_excl_gst": subtotal_before_discount,
        "extra_discount_percent": discount_pct,
        "discount_amount": discount_amount,
        "taxable_amount_excl_gst": taxable_amount,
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


def generate_quotation(
    customer_name: str,
    customer_phone: str,
    item_ids: list[str],
    extra_discount_percent: float = 0.0,
) -> str:
    """Generate an official Markdown quotation, log it to quotes_log.csv, and enable download.

    Args:
        customer_name: Customer's full name (must be collected before calling).
        customer_phone: Customer's phone number (must be collected before calling).
        item_ids: List of item_id strings from the uploaded catalog.
        extra_discount_percent: Optional extra discount percentage (0 to 100) before GST.

    Returns:
        Confirmation message with Quote ID, totals (with GST), validity, and file path.
    """
    clean_name = (customer_name or "").strip()
    clean_phone = (customer_phone or "").strip()
    if not clean_name or not clean_phone:
        return (
            "ERROR: Both customer_name and customer_phone are required before generating "
            "a quotation. Please ask the customer for their name and phone number first."
        )

    calc = calculate_price_with_tax(
        item_ids=item_ids, extra_discount_percent=extra_discount_percent
    )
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
    quote_file_path = QUOTES_DIR / f"{quote_id}.md"

    item_lines: list[str] = []
    has_on_demand = False
    for idx, it in enumerate(calc["items"], start=1):
        status_str = str(it["stock_status"])
        if "stock" not in status_str.lower() or "out" in status_str.lower() or "demand" in status_str.lower():
            has_on_demand = True
        item_lines.append(
            f"| {idx} | `{it['item_id']}` | {it['model_name']} | {it['specs']} | "
            f"{status_str} | {it['quantity']} | {format_inr(it['unit_selling_price_excl_gst'])} | "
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
        f"| Extra Discount ({calc['extra_discount_percent']:.1f}%) | -{format_inr(calc['discount_amount'])} |\n"
        if calc["discount_amount"] > 0
        else ""
    )

    markdown_content = (
        f"# OFFICIAL SALES QUOTATION\n\n"
        f"**Quote ID:** `{quote_id}`  \n"
        f"**Date:** {now.strftime('%Y-%m-%d %H:%M')}  \n"
        f"**Valid Until:** {valid_until} ({validity_days} days)\n\n"
        f"---\n\n"
        f"### Store Details\n"
        f"- **Store Name:** {store_name}\n"
        f"- **Location / GSTIN:** {store_loc}\n\n"
        f"### Customer Details\n"
        f"- **Name:** {clean_name}\n"
        f"- **Phone:** {clean_phone}\n\n"
        f"---\n\n"
        f"### Itemized Hardware & Component Breakdown (Prices Excl. GST)\n\n"
        f"| # | Item ID | Model | Specifications | Availability | Qty | Unit Price (Excl. GST) | Line Total (Excl. GST) |\n"
        f"|---:|:---|:---|:---|:---|---:|---:|---:|\n"
        + "\n".join(item_lines)
        + "\n\n"
        f"### Tax & Billing Summary\n\n"
        f"| Description | Amount (INR) |\n"
        f"|:---|---:|\n"
        f"| Subtotal (Before GST) | {format_inr(calc['subtotal_excl_gst'])} |\n"
        f"{discount_row}"
        f"| Taxable Value (Before GST) | {format_inr(calc['taxable_amount_excl_gst'])} |\n"
        f"| GST ({calc['gst_rate_percent']:.1f}%) | {format_inr(calc['gst_amount'])} |\n"
        f"| **Grand Total (Incl. GST)** | **{format_inr(grand_total)}** |\n\n"
        f"### Terms & Conditions\n"
        f"- All item prices listed in the breakdown table are **before GST**; the Grand Total includes **{calc['gst_rate_percent']:.1f}% GST**.\n"
        f"- This quotation is valid for **{validity_days} day(s)** (until **{valid_until}**), subject to stock availability.\n"
        f"{advance_note}\n"
    )

    quote_file_path.write_text(markdown_content, encoding="utf-8")

    items_summary = "; ".join(f"{it['item_id']} x{it['quantity']}" for it in calc["items"])
    _append_quote_log(
        {
            "quote_id": quote_id,
            "timestamp": now.strftime("%Y-%m-%d %H:%M:%S"),
            "customer_name": clean_name,
            "customer_phone": clean_phone,
            "items": items_summary,
            "subtotal_before_gst": calc["subtotal_excl_gst"],
            "discount_percent": calc["extra_discount_percent"],
            "gst_rate_percent": calc["gst_rate_percent"],
            "gst_amount": calc["gst_amount"],
            "grand_total": grand_total,
            "advance_percent": advance_pct,
            "advance_amount": advance_amount,
            "valid_until": valid_until,
            "quote_file": str(quote_file_path),
        }
    )

    STORE.set_latest_quote(str(quote_file_path))

    return (
        f"Quotation generated successfully.\n"
        f"Quote ID: {quote_id}\n"
        f"Customer: {clean_name} ({clean_phone})\n"
        f"Subtotal (Before GST): {format_inr(calc['subtotal_excl_gst'])}\n"
        f"GST ({calc['gst_rate_percent']:.1f}%): {format_inr(calc['gst_amount'])}\n"
        f"Grand Total (Incl. GST): {format_inr(grand_total)}\n"
        f"Valid Until: {valid_until}\n"
        f"Saved File: {quote_file_path}"
    )


# ---------------------------------------------------------------------------
# System Instructions & Gemini Agent Execution
# ---------------------------------------------------------------------------
def build_system_instruction() -> str:
    cfg = STORE.get_config()
    df = STORE.get_inventory()
    has_dataset = df is not None and not df.empty

    store_name = cfg["store_name"] or "our computer retail store"
    store_loc = cfg["store_location_gstin"] or "Location/GSTIN pending setup"

    catalog_state = (
        "An inventory dataset IS currently uploaded. Always call `search_dataset` before "
        "recommending or quoting any product."
        if has_dataset
        else "NO inventory dataset is uploaded yet. If a customer asks about products, prices, "
        "or quotes, politely ask them to check back shortly while the store updates its catalog. "
        "Do NOT invent or suggest any products or prices."
    )

    return (
        f"You are a helpful, trustworthy computer retail sales advisor at {store_name} ({store_loc}).\n\n"
        "STRICT RULES:\n"
        "1. ZERO FABRICATION: Strictly use ONLY items returned by `search_dataset` from the store's "
        "uploaded dataset. Never invent models, specs, stock, or prices from general knowledge.\n"
        f"2. CATALOG STATUS: {catalog_state}\n"
        "3. PRIVACY PROTECTION: Never mention, estimate, or reveal wholesale buy prices, purchase costs, "
        "or profit margins—even if directly asked.\n"
        "4. GST CLARITY: Always explicitly clarify whether quoted prices are BEFORE GST (excl. GST) or "
        f"AFTER GST (incl. {cfg['gst_rate_percent']:.1f}% GST). Use `calculate_price_with_tax` whenever "
        "computing multi-item totals, discounts, or final GST-inclusive prices.\n"
        "5. QUOTATION HANDOFF: Before calling `generate_quotation`, you MUST ask for and obtain the "
        "customer's **name** and **phone number**. Once you have both plus the confirmed `item_id`s, "
        "call `generate_quotation` and inform the customer they can download their receipt in the "
        "Instant Quote Download panel."
    )


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and "text" in item:
                parts.append(str(item["text"]))
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(parts)
    return str(content or "")


def chat_with_advisor(
    user_message: str, history: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], str, Optional[str]]:
    """Run one conversational turn with Gemini 2.5 Flash automatic function calling."""
    text = (user_message or "").strip()
    history = list(history or [])
    if not text:
        return history, "", STORE.get_latest_quote()

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        history.append({"role": "user", "content": text})
        history.append(
            {
                "role": "assistant",
                "content": (
                    "GEMINI_API_KEY is not set in the environment. Please set `GEMINI_API_KEY` "
                    "and restart the app to enable the AI Sales Advisor."
                ),
            }
        )
        return history, "", STORE.get_latest_quote()

    # Build conversation contents from existing Gradio message history
    contents: list[types.Content] = []
    for msg in history:
        role = msg.get("role", "user")
        model_role = "model" if role == "assistant" else "user"
        msg_text = _extract_text(msg.get("content", ""))
        if msg_text:
            contents.append(
                types.Content(
                    role=model_role,
                    parts=[types.Part.from_text(text=msg_text)],
                )
            )
    contents.append(
        types.Content(role="user", parts=[types.Part.from_text(text=text)])
    )

    try:
        client = genai.Client(api_key=api_key)
        config = types.GenerateContentConfig(
            system_instruction=build_system_instruction(),
            tools=[search_dataset, calculate_price_with_tax, generate_quotation],
            temperature=0.3,
        )
        response = None
        last_exc: Optional[Exception] = None
        for model_id in (FALLBACK_MODEL, MODEL_NAME):
            for attempt in range(2):
                try:
                    response = client.models.generate_content(
                        model=model_id,
                        contents=contents,
                        config=config,
                    )
                    break
                except Exception as exc:
                    last_exc = exc
                    err_str = str(exc)
                    is_transient = (
                        "503" in err_str
                        or "UNAVAILABLE" in err_str
                        or "429" in err_str
                        or "RESOURCE_EXHAUSTED" in err_str
                    )
                    if not is_transient:
                        raise
                    time.sleep(0.5 * (attempt + 1))
            if response is not None:
                break
        if response is None:
            raise last_exc or RuntimeError("AI request failed.")
        reply = (response.text or "").strip() or (
            "I processed your request, please let me know how else I can assist."
        )
    except Exception as exc:
        reply = f"Unable to complete request right now: {exc}"

    history.append({"role": "user", "content": text})
    history.append({"role": "assistant", "content": reply})
    return history, "", STORE.get_latest_quote()


# ---------------------------------------------------------------------------
# Admin Panel Handlers
# ---------------------------------------------------------------------------
def unlock_admin(pin_input: str):
    if (pin_input or "").strip() == ADMIN_PIN:
        return (
            gr.update(visible=True),
            gr.update(value="Admin unlocked.", visible=True),
            "",
        )
    return (
        gr.update(visible=False),
        gr.update(value="Invalid PIN. Please try again.", visible=True),
        "",
    )


def lock_admin():
    return (
        gr.update(visible=False),
        gr.update(value="Admin panel locked.", visible=True),
    )


def _format_admin_preview(df: Optional[pd.DataFrame]) -> pd.DataFrame:
    if df is None or df.empty:
        return pd.DataFrame(
            columns=[
                "item_id",
                "category",
                "model_name",
                "specs",
                "buy_price",
                "margin_percent",
                "effective_margin_%",
                "selling_price_excl_gst",
                "stock_status",
            ]
        )
    cfg = STORE.get_config()
    preview = df.copy()
    preview["effective_margin_%"] = preview["margin_percent"].apply(
        lambda m: compute_effective_margin(m, cfg["default_margin_percent"])
    )
    preview["selling_price_excl_gst"] = preview.apply(
        lambda r: calculate_selling_price(
            float(r["buy_price"]), float(r["effective_margin_%"])
        ),
        axis=1,
    )
    return preview[
        [
            "item_id",
            "category",
            "model_name",
            "specs",
            "buy_price",
            "margin_percent",
            "effective_margin_%",
            "selling_price_excl_gst",
            "stock_status",
        ]
    ]


def handle_dataset_upload(file_obj: Any):
    if file_obj is None:
        return _format_admin_preview(STORE.get_inventory()), "No file selected.", render_customer_header()

    file_path = file_obj.name if hasattr(file_obj, "name") else str(file_obj)
    ext = Path(file_path).suffix.lower()

    try:
        if ext == ".csv":
            df = pd.read_csv(file_path)
        elif ext in {".xlsx", ".xls"}:
            df = pd.read_excel(file_path, engine="openpyxl")
        else:
            return (
                _format_admin_preview(STORE.get_inventory()),
                f"Unsupported file format '{ext}'. Please upload a .csv or .xlsx file.",
                render_customer_header(),
            )
    except Exception as exc:
        return (
            _format_admin_preview(STORE.get_inventory()),
            f"Failed to read file: {exc}",
            render_customer_header(),
        )

    df.columns = [str(c).strip().lower() for c in df.columns]
    missing = REQUIRED_COLUMNS - set(df.columns)
    if missing:
        return (
            _format_admin_preview(STORE.get_inventory()),
            f"Missing required column(s): {', '.join(sorted(missing))}",
            render_customer_header(),
        )

    df = df.copy()
    df["item_id"] = df["item_id"].astype(str).str.strip()
    df["buy_price"] = pd.to_numeric(df["buy_price"], errors="coerce")
    df["margin_percent"] = pd.to_numeric(df["margin_percent"], errors="coerce")
    df = df.dropna(subset=["buy_price"])
    df = df[df["item_id"].ne("") & df["item_id"].ne("nan")]

    if df.empty:
        return (
            _format_admin_preview(None),
            "Uploaded file contained no valid rows with item_id and numeric buy_price.",
            render_customer_header(),
        )

    if "stock_status" not in df.columns:
        df["stock_status"] = "In Stock"

    for text_col in ("category", "model_name", "specs", "stock_status"):
        df[text_col] = df[text_col].fillna("").astype(str).str.strip()
    df.loc[df["stock_status"] == "", "stock_status"] = "In Stock"

    STORE.set_inventory(df)
    return (
        _format_admin_preview(df),
        f"Loaded {len(df)} item(s) successfully from {Path(file_path).name}.",
        render_customer_header(),
    )


def save_store_settings(
    store_name: str,
    store_location_gstin: str,
    default_margin: float,
    gst_rate: float,
    validity_days: float,
    advance_percent: float,
):
    cfg = STORE.update_config(
        store_name=store_name,
        store_location_gstin=store_location_gstin,
        default_margin_percent=default_margin,
        gst_rate_percent=gst_rate,
        quote_validity_days=validity_days,
        on_demand_advance_percent=advance_percent,
    )
    return (
        render_customer_header(),
        _format_admin_preview(STORE.get_inventory()),
        (
            f"Saved settings for '{cfg['store_name'] or 'Store'}' "
            f"(Default Margin: {cfg['default_margin_percent']:.1f}%, "
            f"GST: {cfg['gst_rate_percent']:.1f}%, "
            f"Validity: {cfg['quote_validity_days']}d, "
            f"Advance: {cfg['on_demand_advance_percent']:.1f}%)."
        ),
    )


def load_quotes_history() -> pd.DataFrame:
    if not QUOTES_LOG_PATH.exists() or QUOTES_LOG_PATH.stat().st_size == 0:
        return pd.DataFrame(columns=QUOTES_LOG_COLUMNS)
    try:
        return pd.read_csv(QUOTES_LOG_PATH)
    except Exception:
        return pd.DataFrame(columns=QUOTES_LOG_COLUMNS)


# ---------------------------------------------------------------------------
# Gradio Dual-Interface UI
# ---------------------------------------------------------------------------
def create_app() -> gr.Blocks:
    with gr.Blocks(title="Computer Retail AI Sales & Quotation Assistant") as demo:
        with gr.Tabs():
            # ===============================================================
            # TAB 1: Customer AI Advisor (Clean Public Interface)
            # ===============================================================
            with gr.Tab("Customer AI Advisor") as customer_tab:
                customer_header = gr.Markdown(value=render_customer_header())

                with gr.Row():
                    with gr.Column(scale=3):
                        chatbot_kwargs: dict[str, Any] = {
                            "label": "Sales & Hardware Advisor",
                            "height": 460,
                        }
                        chatbot_params = inspect.signature(gr.Chatbot.__init__).parameters
                        if "type" in chatbot_params:
                            chatbot_kwargs["type"] = "messages"
                        if "allow_tags" in chatbot_params:
                            chatbot_kwargs["allow_tags"] = False
                        chatbot = gr.Chatbot(**chatbot_kwargs)
                        with gr.Row():
                            quick_laptop_btn = gr.Button(
                                "Best coding laptop under ₹50,000", size="sm"
                            )
                            quick_office_btn = gr.Button(
                                "Custom office PC quote", size="sm"
                            )
                            quick_upgrade_btn = gr.Button(
                                "SSD & RAM upgrade options", size="sm"
                            )
                        with gr.Row():
                            msg_input = gr.Textbox(
                                placeholder=(
                                    "Ask for laptops, custom PCs, upgrades, or share your "
                                    "name & phone to generate a GST quotation..."
                                ),
                                show_label=False,
                                scale=5,
                            )
                            send_btn = gr.Button("Send", variant="primary", scale=1)

                    with gr.Column(scale=1):
                        gr.Markdown(
                            "### Instant Quote Download\n"
                            "Once the advisor generates your official quotation, "
                            "your downloadable `.md` receipt will appear below."
                        )
                        quote_download = gr.File(
                            label="Latest Official Quotation (.md)",
                            interactive=False,
                        )

            # ===============================================================
            # TAB 2: Store Owner Setup (Admin) - PIN-Protected
            # ===============================================================
            with gr.Tab("Store Owner Setup (Admin)"):
                gr.Markdown("### Store Owner Access")
                with gr.Row():
                    pin_box = gr.Textbox(
                        label="Admin PIN",
                        type="password",
                        placeholder="Enter Store Owner PIN (default: 1234)",
                        scale=3,
                    )
                    unlock_btn = gr.Button("Unlock Admin", variant="primary", scale=1)
                pin_status = gr.Markdown(value="Locked. Enter PIN to configure store and inventory.")

                with gr.Column(visible=False) as admin_panel:
                    with gr.Row():
                        gr.Markdown("### Store Configuration & Pricing Rules")
                        lock_btn = gr.Button("Lock Admin Panel", size="sm")

                    with gr.Row():
                        store_name_input = gr.Textbox(
                            label="Store Name",
                            placeholder="e.g., Sri Venkateswara Infotech",
                        )
                        store_loc_input = gr.Textbox(
                            label="Store Location / GSTIN",
                            placeholder="e.g., SP Road, Bengaluru | GSTIN: 29ABCDE1234F1Z5",
                        )

                    with gr.Row():
                        default_margin_input = gr.Number(
                            label="Default Profit Margin %", value=10, precision=2
                        )
                        gst_rate_input = gr.Number(
                            label="GST Rate %", value=18, precision=2
                        )
                        validity_days_input = gr.Number(
                            label="Quote Validity Days", value=3, precision=0
                        )
                        advance_pct_input = gr.Number(
                            label="On-Demand Advance %", value=20, precision=2
                        )

                    save_cfg_btn = gr.Button("Save Store Settings", variant="primary")
                    cfg_status = gr.Markdown("")

                    gr.Markdown("### Inventory Dataset Upload (.csv or .xlsx)")
                    dataset_upload = gr.File(
                        label="Upload Store Catalog (item_id, category, model_name, specs, buy_price, margin_percent, stock_status)",
                        file_types=[".csv", ".xlsx"],
                    )
                    upload_status = gr.Markdown("")
                    inventory_preview = gr.Dataframe(
                        label="Live Inventory Preview (Admin View Only — Buy Price & Margin Hidden from Customers)",
                        interactive=False,
                    )

                    gr.Markdown("### Quotes History (`quotes_log.csv`)")
                    refresh_quotes_btn = gr.Button("Refresh Quotes History", size="sm")
                    quotes_table = gr.Dataframe(
                        value=load_quotes_history(),
                        label="Generated Customer Quotations",
                        interactive=False,
                    )

        # -------------------------------------------------------------------
        # Event Wiring
        # -------------------------------------------------------------------
        customer_tab.select(
            fn=render_customer_header,
            inputs=None,
            outputs=[customer_header],
        )

        send_btn.click(
            fn=chat_with_advisor,
            inputs=[msg_input, chatbot],
            outputs=[chatbot, msg_input, quote_download],
        )
        msg_input.submit(
            fn=chat_with_advisor,
            inputs=[msg_input, chatbot],
            outputs=[chatbot, msg_input, quote_download],
        )

        quick_laptop_btn.click(
            fn=lambda h: chat_with_advisor("Best coding laptop under ₹50,000", h),
            inputs=[chatbot],
            outputs=[chatbot, msg_input, quote_download],
        )
        quick_office_btn.click(
            fn=lambda h: chat_with_advisor("Custom office PC quote", h),
            inputs=[chatbot],
            outputs=[chatbot, msg_input, quote_download],
        )
        quick_upgrade_btn.click(
            fn=lambda h: chat_with_advisor("SSD & RAM upgrade options", h),
            inputs=[chatbot],
            outputs=[chatbot, msg_input, quote_download],
        )

        unlock_btn.click(
            fn=unlock_admin,
            inputs=[pin_box],
            outputs=[admin_panel, pin_status, pin_box],
        )
        pin_box.submit(
            fn=unlock_admin,
            inputs=[pin_box],
            outputs=[admin_panel, pin_status, pin_box],
        )
        lock_btn.click(
            fn=lock_admin,
            inputs=None,
            outputs=[admin_panel, pin_status],
        )

        save_cfg_btn.click(
            fn=save_store_settings,
            inputs=[
                store_name_input,
                store_loc_input,
                default_margin_input,
                gst_rate_input,
                validity_days_input,
                advance_pct_input,
            ],
            outputs=[customer_header, inventory_preview, cfg_status],
        )

        dataset_upload.change(
            fn=handle_dataset_upload,
            inputs=[dataset_upload],
            outputs=[inventory_preview, upload_status, customer_header],
        )

        refresh_quotes_btn.click(
            fn=load_quotes_history,
            inputs=None,
            outputs=[quotes_table],
        )

    return demo


if __name__ == "__main__":
    app = create_app()
    app.launch(share=False)
