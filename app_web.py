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
import re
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

MODEL_NAME = "gemini-4-hydrogen"
FALLBACK_MODEL = "gemini-3.1-flash-lite"
MAX_HISTORY_MESSAGES = 20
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
                "stock_status": str(norm.get("stock_status") or "").strip() or "In Stock",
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
    "a", "all", "an", "and", "any", "anything", "are", "at", "available", "affordable",
    "best", "below", "budget", "build", "can", "catalog", "cheap", "compatible", "compare",
    "computer", "computers", "cost", "could", "custom", "do", "everything", "find", "for",
    "from", "generate", "get", "give", "good", "have", "hello", "help", "hi", "how", "i",
    "in", "inr", "is", "it", "item", "items", "lakh", "lakhs", "less", "list", "looking",
    "max", "maximum", "me", "model", "models", "most", "much", "my", "name", "need", "of",
    "official", "on", "option", "options", "or", "particular", "phone", "please", "price",
    "prices", "product", "products", "quote", "quotation", "recommend", "rs", "rupee",
    "rupees", "same", "search", "see", "select", "show", "spec", "specs", "specification",
    "specifications", "stock", "store", "suggest", "suitable", "tell", "than", "that", "the",
    "this", "thousand", "to", "under", "up", "upgrade", "upgrades", "upto", "want", "what",
    "which", "within", "with", "you", "your",
}

_BUDGET_QUERY_RE = re.compile(
    r"\b(?:under|below|less\s+than|at\s+most|up\s+to|upto|within|max(?:imum)?|"
    r"budget(?:\s+of|\s+is)?)\s*(?:₹|rs\.?|inr)?\s*"
    r"(?P<amount>\d[\d,]*(?:\.\d+)?)\s*(?P<unit>k|thousand|l|lakh|lakhs)?\b",
    re.IGNORECASE,
)

_CATEGORY_SYNONYMS = {
    "notebook": "laptop",
    "notebooks": "laptop",
    "pc": "desktop",
    "pcs": "desktop",
    "cpu": "processor",
    "cpus": "processor",
    "gpu": "graphics card",
    "gpus": "graphics card",
}


def _singular_search_term(term: str) -> str:
    if term == "accessories":
        return "accessory"
    if term in {"series", "species"}:
        return term
    if term.endswith("ies") and len(term) > 4:
        return term[:-3] + "y"
    if term.endswith("s") and not term.endswith(("ss", "ics")) and term != "graphics":
        return term[:-1]
    return term


def _infer_search_constraints(
    query_text: str, rows: list[dict[str, Any]]
) -> tuple[Optional[str], Optional[str], Optional[float]]:
    query_tokens = [
        _singular_search_term(token)
        for token in _norm_specs(query_text).split()
    ]
    query_token_set = set(query_tokens)

    categories = {
        str(row.get("category") or "").strip()
        for row in rows
        if str(row.get("category") or "").strip()
    }
    matched_categories: set[str] = set()
    for category in categories:
        category_tokens = [
            _singular_search_term(token)
            for token in _norm_specs(category).split()
        ]
        if category_tokens and all(token in query_token_set for token in category_tokens):
            matched_categories.add(category)

    category_names = {
        " ".join(_singular_search_term(token) for token in _norm_specs(category).split()): category
        for category in categories
    }
    for alias, target in _CATEGORY_SYNONYMS.items():
        if alias in query_token_set:
            target_key = " ".join(_singular_search_term(token) for token in _norm_specs(target).split())
            if target_key in category_names:
                matched_categories.add(category_names[target_key])
    category = next(iter(matched_categories)) if len(matched_categories) == 1 else None
    has_capacity_spec = any(
        re.fullmatch(r"\d+(?:gb|tb|mhz|ghz)", token)
        or token in {"ddr3", "ddr4", "ddr5"}
        for token in query_tokens
    )
    if category and _norm_specs(category) in {"ram", "memory", "storage", "ssd", "hdd"} and has_capacity_spec:
        category = None

    item_text = " ".join(
        f"{row.get('item_id', '')} {row.get('category', '')} "
        f"{row.get('model_name', '')} {row.get('specs', '')}"
        for row in rows
    ).lower()
    keyword_tokens: list[str] = []
    for token in query_tokens:
        if (
            token in _SPEC_STOP_WORDS
            or token.isdigit()
            or re.fullmatch(r"\d+(?:k|thousand|l|lakh|lakhs)", token)
        ):
            continue
        if token in _CATEGORY_SYNONYMS and token not in item_text:
            continue
        if token not in keyword_tokens:
            keyword_tokens.append(token)
    keyword = " ".join(keyword_tokens) or None

    budget_match = _BUDGET_QUERY_RE.search(query_text or "")
    budget: Optional[float] = None
    if budget_match:
        try:
            budget = float(budget_match.group("amount").replace(",", ""))
            unit = (budget_match.group("unit") or "").lower()
            if unit in {"k", "thousand"}:
                budget *= 1_000
            elif unit in {"l", "lakh", "lakhs"}:
                budget *= 100_000
        except ValueError:
            budget = None

    return category, keyword, budget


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

    category, keyword, budget = _infer_search_constraints(query_text, rows)
    filtered = []
    for item in by_id.values():
        if category and _norm_specs(item["category"]) != _norm_specs(category):
            continue
        item_text = _norm_specs(
            f"{item['item_id']} {item['category']} {item['model_name']} {item['specs']}"
        )
        if keyword and any(token not in item_text for token in keyword.split()):
            continue
        if budget is not None and item["selling_price"] > budget:
            continue
        filtered.append(item)
    return sorted(filtered, key=lambda item: (item["selling_price"], item["model_name"]))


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
    if QUOTES_LOG_PATH.exists() and QUOTES_LOG_PATH.stat().st_size > 0:
        with QUOTES_LOG_PATH.open("r", newline="", encoding="utf-8") as fh:
            reader = csv.DictReader(fh)
            existing_fields = list(reader.fieldnames or [])
            existing_rows = list(reader) if existing_fields != QUOTES_LOG_COLUMNS else None
        if existing_rows is not None:
            with QUOTES_LOG_PATH.open("w", newline="", encoding="utf-8") as fh:
                writer = csv.DictWriter(fh, fieldnames=QUOTES_LOG_COLUMNS)
                writer.writeheader()
                for prev in existing_rows:
                    if not (prev.get("status") or "").strip():
                        prev["status"] = "Pending Approval"
                    writer.writerow({k: prev.get(k, "") for k in QUOTES_LOG_COLUMNS})
                writer.writerow({k: row_data.get(k, "") for k in QUOTES_LOG_COLUMNS})
            return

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
    for r in rows:
        if not (r.get("status") or "").strip():
            r["status"] = "Pending Approval"
    rows.reverse()
    return rows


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
            if not (row.get("status") or "").strip():
                row["status"] = "Pending Approval"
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
    quote_path = QUOTES_DIR / f"{quote_id}.html"
    quote_path.write_text(build_quote_html(quote_doc), encoding="utf-8")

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
        "Quotation generated and rendered as an Official Sales Quotation Document.\n"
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
        "6. Preserve any category, product, model, and specification the customer requests as strict search filters. Never return unrelated categories or broaden a filter to fill results. Return all products that match the requested filters and budget.\n"
        "7. If the customer gives only a budget without a category, product, or spec, search all categories.\n"
        "8. After calling `generate_quotation`, let the customer know their formatted Quotation Document is displayed on screen and awaits Store Owner approval before payment unlocks."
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
        requested_category, requested_keyword, requested_budget = _infer_search_constraints(
            message, STORE.get_inventory()
        )
        if requested_category is not None or requested_keyword is not None:
            category = requested_category
            keyword = requested_keyword
        elif requested_budget is not None:
            category = None
            keyword = None
        if requested_budget is not None:
            max_budget = requested_budget
        res = search_dataset(category=category, max_budget=max_budget, keyword=keyword)
        for item in res.get("items", []):
            if item["item_id"] not in matched_items:
                matched_items[item["item_id"]] = item
        return res

    client = genai.Client(api_key=api_key)
    config = types.GenerateContentConfig(
        system_instruction=build_system_instruction(),
        tools=[tracked_search_dataset, calculate_price_with_tax, generate_quotation],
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
        return {
            "error": (
                "AI service is temporarily experiencing high traffic. "
                f"Please try again in a few seconds. ({last_exc})"
            )
        }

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


HTML_PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Retail Quote AI — Computer Sales & GST Quotation Assistant</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,400..700;1,9..40,400..700&family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@500;600;700&display=swap" rel="stylesheet" />
<style>
  :root {
    --font-display: "Plus Jakarta Sans", system-ui, sans-serif;
    --font-sans: "DM Sans", system-ui, sans-serif;
    --font-mono: "JetBrains Mono", ui-monospace, monospace;
    --bg-canvas: #f4f6f9;
    --bg-surface: #ffffff;
    --ink: #0f172a;
    --ink-muted: #475569;
    --ink-subtle: #64748b;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --accent: #1d4ed8;
    --accent-hover: #1e40af;
  }
  * { box-sizing: border-box; }
  body {
    font-family: var(--font-sans);
    background: var(--bg-canvas);
    color: var(--ink);
    margin: 0;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    -webkit-font-smoothing: antialiased;
  }
  h1, h2, h3, h4, .font-display { font-family: var(--font-display); }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .tabular { font-variant-numeric: tabular-nums; }
  .hidden { display: none !important; }
  button, input, select { font-family: inherit; }
  button {
    cursor: pointer;
    border: 1px solid var(--border-strong);
    background: #fff;
    color: var(--ink);
    padding: 8px 14px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    transition: background-color 0.15s, border-color 0.15s, transform 0.15s, box-shadow 0.15s;
  }
  button:hover:not(:disabled) { background: #f8fafc; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
  button.dark { background: var(--ink); color: #fff; border-color: var(--ink); }
  button.dark:hover:not(:disabled) { background: #1e293b; }
  button.ghost { border-color: transparent; background: transparent; color: var(--ink-muted); }
  button.ghost:hover:not(:disabled) { background: #f1f5f9; color: var(--ink); }
  input, select {
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    font-size: 13.5px;
    color: var(--ink);
    background: #fff;
  }
  input:focus, select:focus { outline: 2px solid var(--accent); outline-offset: 1px; border-color: var(--accent); }
  label { display: block; font-size: 12px; font-weight: 600; color: #334155; margin-bottom: 6px; }

  /* 3-Zone Top Bar */
  .topbar {
    background: #fff;
    border-bottom: 1px solid var(--border);
  }
  .topbar-inner {
    max-width: 1280px;
    margin: 0 auto;
    padding: 0 24px;
    height: 56px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
  }
  .brand-btn {
    border: none;
    background: transparent;
    padding: 0;
    font-family: var(--font-display);
    font-size: 17px;
    font-weight: 700;
    letter-spacing: -0.015em;
    color: var(--ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 260px;
  }
  .brand-btn:hover { background: transparent; }
  .nav-links { display: flex; align-items: center; gap: 24px; }
  .nav-link {
    border: none;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    background: transparent;
    padding: 6px 0;
    font-size: 13.5px;
    font-weight: 500;
    color: var(--ink-muted);
    white-space: nowrap;
  }
  .nav-link:hover { background: transparent; color: var(--ink); }
  .nav-link.active { color: var(--ink); border-bottom-color: var(--accent); font-weight: 600; }
  @media (max-width: 780px) { .nav-links { display: none; } .topbar-inner { padding: 0 16px; } }

  /* Main Container */
  main {
    flex: 1;
    max-width: 1280px;
    width: 100%;
    margin: 0 auto;
    padding: 24px;
  }
  @media (max-width: 640px) { main { padding: 16px; } }

  /* Storefront Banner */
  .hero-banner {
    background: #0f172a;
    color: #fff;
    border-radius: 16px;
    padding: 22px 26px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
    flex-wrap: wrap;
    margin-bottom: 26px;
    box-shadow: 0 1px 2px rgba(15,23,42,0.06);
  }
  .hero-eyebrow { font-size: 12px; font-weight: 500; color: #cbd5e1; margin-bottom: 4px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .hero-dot { color: #60a5fa; font-weight: 700; }
  .hero-title { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; color: #fff; }
  .hero-loc { margin-top: 5px; font-size: 13px; color: #cbd5e1; }
  .hero-metrics { display: flex; align-items: center; flex-wrap: wrap; gap: 0; }
  .hero-metric { padding: 0 18px; border-left: 1px solid rgba(148,163,184,0.28); }
  .hero-metric:first-child { padding-left: 0; border-left: none; }
  .hero-metric-lbl { font-size: 11px; color: #94a3b8; }
  .hero-metric-val { font-size: 14px; font-weight: 600; color: #fff; margin-top: 2px; font-variant-numeric: tabular-nums; }
  @media (max-width: 640px) {
    .hero-metric { padding: 6px 14px 6px 0; border-left: none; }
  }

  /* Workspace Grid */
  .workspace-grid {
    display: grid;
    grid-template-columns: minmax(0, 8fr) minmax(0, 4fr);
    gap: 22px;
    align-items: stretch;
    margin-bottom: 30px;
  }
  @media (max-width: 980px) { .workspace-grid { grid-template-columns: 1fr; } }

  .panel {
    background: #fff;
    border: 1px solid var(--border);
    border-radius: 16px;
    box-shadow: 0 1px 2px rgba(15,23,42,0.04);
    overflow: hidden;
  }
  .panel-header {
    padding: 16px 20px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: #fff;
  }
  .panel-title { margin: 0; font-size: 15.5px; font-weight: 700; color: var(--ink); }
  .panel-sub { font-size: 12px; color: var(--ink-subtle); margin-top: 2px; }

  /* Chat Column */
  .chat-panel { display: flex; flex-direction: column; min-height: 540px; }
  .chat-viewport {
    flex: 1;
    max-height: 520px;
    overflow-y: auto;
    padding: 20px;
    background: #fafbfc;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .empty-advisor {
    margin: auto;
    max-width: 560px;
    text-align: center;
    padding: 24px 8px;
  }
  .empty-icon {
    width: 42px; height: 42px;
    border-radius: 12px;
    background: #f1f5f9;
    border: 1px solid var(--border);
    display: inline-flex; align-items: center; justify-content: center;
    font-family: var(--font-mono); font-size: 13px; font-weight: 700; color: #334155;
    margin-bottom: 12px;
  }
  .empty-title { margin: 0 0 6px 0; font-size: 17px; font-weight: 700; color: var(--ink); }
  .empty-desc { margin: 0; font-size: 13px; color: var(--ink-muted); line-height: 1.55; }
  .steps-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 16px;
    margin-top: 20px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
    text-align: left;
  }
  @media (max-width: 600px) { .steps-grid { grid-template-columns: 1fr; } }
  .step-tag { font-family: var(--font-mono); font-size: 11px; font-weight: 600; color: var(--accent); margin-bottom: 4px; }
  .step-text { font-size: 12px; color: var(--ink-muted); line-height: 1.45; margin: 0; }

  .msg-row-user { display: flex; justify-content: flex-end; }
  .msg-user {
    max-width: 85%;
    background: #0f172a;
    color: #fff;
    padding: 11px 16px;
    border-radius: 16px 16px 4px 16px;
    font-size: 13.5px;
    line-height: 1.5;
    white-space: pre-wrap;
  }
  .msg-assistant {
    width: 100%;
    background: #fff;
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    font-size: 13.5px;
    line-height: 1.55;
    color: #1e293b;
  }
  .msg-assistant p { margin: 6px 0; }
  .msg-assistant ul, .msg-assistant ol { margin: 6px 0; padding-left: 20px; }
  .msg-assistant code { font-family: var(--font-mono); font-size: 12px; background: #f1f5f9; padding: 1px 5px; border-radius: 4px; }
  .msg-assistant table { width: 100%; border-collapse: collapse; font-size: 12px; margin: 8px 0; border: 1px solid var(--border); }
  .msg-assistant th, .msg-assistant td { border-bottom: 1px solid var(--border); padding: 7px 10px; text-align: left; }
  .msg-assistant th { background: #f8fafc; font-weight: 600; }

  .selection-bar {
    padding: 10px 20px;
    background: #eff6ff;
    border-top: 1px solid #bfdbfe;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 12px;
  }
  .composer-box { padding: 14px 20px; border-top: 1px solid var(--border); background: #fff; }
  .quick-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .quick-chip {
    background: #f8fafc;
    border: 1px solid var(--border);
    color: #334155;
    font-size: 12px;
    font-weight: 500;
    padding: 6px 11px;
    border-radius: 8px;
  }
  .quick-chip:hover:not(:disabled) { background: #f1f5f9; border-color: var(--border-strong); }

  /* Quotation Panel */
  .quote-panel { padding: 20px; display: flex; flex-direction: column; gap: 14px; }
  .quote-sheet { border: 1px solid var(--border); border-radius: 12px; overflow: hidden; background: #fff; font-size: 12px; }
  .quote-sheet-hdr { background: #0f172a; color: #fff; padding: 14px 16px; }
  .quote-sheet-id { font-family: var(--font-mono); font-size: 12px; font-weight: 600; color: #93c5fd; margin-top: 3px; word-break: break-all; }
  .quote-sheet-body { padding: 14px 16px; }

  /* Catalog Toolbar & Grid */
  .catalog-toolbar {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 14px;
    flex-wrap: wrap;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 16px;
  }
  .cat-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    background: #e2e8f0;
    padding: 4px;
    border-radius: 8px;
  }
  .cat-tab {
    border: none;
    background: transparent;
    color: #475569;
    font-size: 12px;
    font-weight: 500;
    padding: 5px 10px;
    border-radius: 6px;
  }
  .cat-tab.active { background: #fff; color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(15,23,42,0.06); }
  .catalog-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
  }
  @media (max-width: 980px) { .catalog-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 640px) { .catalog-grid { grid-template-columns: 1fr; } }
  .sku-card {
    background: #fff;
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 14px;
    transition: transform 0.15s, box-shadow 0.15s, border-color 0.15s;
  }
  .sku-card:hover { transform: translateY(-2px); box-shadow: 0 4px 12px rgba(15,23,42,0.06); }
  .sku-card.selected { border-color: #2563eb; box-shadow: 0 0 0 1px rgba(37,99,235,0.2); }

  /* Admin Layout */
  .admin-kpis {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    background: #f8fafc;
    border-top: 1px solid var(--border);
  }
  @media (max-width: 780px) { .admin-kpis { grid-template-columns: repeat(2, 1fr); } }
  .admin-kpi { padding: 14px 20px; border-right: 1px solid var(--border); }
  .admin-kpi:last-child { border-right: none; }
  .admin-kpi-lbl { font-size: 11.5px; color: var(--ink-subtle); }
  .admin-kpi-val { font-family: var(--font-mono); font-size: 18px; font-weight: 700; color: var(--ink); margin-top: 3px; }
  .form-grid-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; margin-bottom: 14px; }
  .form-grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; margin-bottom: 16px; }
  @media (max-width: 780px) { .form-grid-2, .form-grid-4 { grid-template-columns: 1fr; } }
  .data-table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 12px; }
  table.data-table { width: 100%; border-collapse: collapse; font-size: 12px; text-align: left; }
  table.data-table th, table.data-table td { border-bottom: 1px solid #f1f5f9; padding: 10px 12px; vertical-align: middle; }
  table.data-table th { background: #f8fafc; color: #475569; font-weight: 600; border-bottom: 1px solid var(--border); white-space: nowrap; }
  table.data-table th.priv, table.data-table td.priv { background: rgba(254,243,199,0.5); color: #78350f; }

  footer {
    border-top: 1px solid var(--border);
    background: #fff;
    padding: 14px 24px;
    font-size: 12px;
    color: var(--ink-subtle);
  }
  .footer-inner { max-width: 1280px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }

  @media print {
    .no-print { display: none !important; }
    body { background: #fff; }
    .panel { border: none; box-shadow: none; }
  }
</style>
</head>
<body>
<header class="topbar no-print">
  <div class="topbar-inner">
    <button type="button" class="brand-btn" id="brandTitle" onclick="jumpTo('top')">Retail Quote AI</button>
    <nav class="nav-links" aria-label="Primary Navigation">
      <button type="button" id="navAdvisor" class="nav-link active" onclick="jumpTo('advisor-workspace')">AI Advisor</button>
      <button type="button" class="nav-link" onclick="jumpTo('store-catalog')">Product Catalog</button>
      <button type="button" class="nav-link" onclick="jumpTo('quotation-panel')">Quotation</button>
      <button type="button" id="navAdmin" class="nav-link" onclick="showTab('admin')">Admin Setup</button>
    </nav>
    <button type="button" id="workspaceSwitchBtn" class="dark" onclick="toggleWorkspace()">Store Owner Setup (Admin)</button>
  </div>
</header>

<main>
  <!-- TAB 1: CUSTOMER AI ADVISOR -->
  <section id="tabCustomer">
    <div class="hero-banner no-print">
      <div style="min-width:0;">
        <div class="hero-eyebrow">
          <span>Authorized Hardware Showroom</span>
          <span class="hero-dot">·</span>
          <span>Live Dataset Pricing</span>
        </div>
        <h1 class="hero-title" id="storeBanner">Computer Retail Storefront</h1>
        <div class="hero-loc" id="storeLoc">Store location & GSTIN awaiting owner configuration</div>
      </div>
      <div class="hero-metrics">
        <div class="hero-metric">
          <div class="hero-metric-lbl">Active Catalog</div>
          <div class="hero-metric-val" id="heroCatalogCount">Awaiting upload</div>
        </div>
        <div class="hero-metric">
          <div class="hero-metric-lbl">GST Rate</div>
          <div class="hero-metric-val" id="heroGst">18%</div>
        </div>
        <div class="hero-metric">
          <div class="hero-metric-lbl">Quote Validity</div>
          <div class="hero-metric-val" id="heroValidity">3 Days</div>
        </div>
        <div id="heroUploadWrap" style="margin-left:16px;">
          <button type="button" style="background:#fff;color:#0f172a;border-color:#fff;font-size:12px;" onclick="showTab('admin')">Upload in Admin</button>
        </div>
      </div>
    </div>

    <div id="advisor-workspace" class="workspace-grid">
      <!-- Chat Column -->
      <section class="panel chat-panel no-print">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Customer AI Advisor</h2>
            <div class="panel-sub">Compare store hardware by workload, specs, or budget and generate official GST quotes.</div>
          </div>
          <button type="button" id="newChatBtn" class="ghost hidden" style="font-size:12px;padding:6px 10px;" onclick="resetChat()">New Chat</button>
        </div>

        <div class="chat-viewport" id="chatLog"></div>

        <div id="selectionBar" class="selection-bar hidden">
          <div>
            Selected (<span id="selCount">0</span>): <span id="selIds" class="mono" style="font-weight:600;"></span>
            <button type="button" class="ghost" style="padding:2px 6px;font-size:11px;margin-left:4px;" onclick="clearSelected()">Clear</button>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" style="font-size:12px;padding:6px 10px;" onclick="sendSelectedGst()">Calculate GST Total</button>
            <button type="button" class="primary" style="font-size:12px;padding:6px 10px;" onclick="sendSelectedQuote()">Quote Selected</button>
          </div>
        </div>

        <div class="composer-box">
          <div class="quick-row">
            <button type="button" class="quick-chip" onclick="sendQuick('Best coding laptop under ₹50,000')">Best coding laptop under ₹50,000</button>
            <button type="button" class="quick-chip" onclick="sendQuick('Custom office PC quote')">Custom office PC quote</button>
            <button type="button" class="quick-chip" onclick="sendQuick('SSD & RAM upgrade options')">SSD & RAM upgrade options</button>
          </div>
          <form onsubmit="event.preventDefault(); sendChat();" style="display:flex;gap:10px;">
            <input id="chatInput" placeholder="Ask for laptops, custom PCs, specs, or share name & phone for a quote..." />
            <button type="submit" id="sendBtn" class="primary" style="white-space:nowrap;padding:9px 18px;">Send</button>
          </form>
        </div>
      </section>

      <!-- Official Quotation Document Panel -->
      <aside id="quotation-panel" class="panel quote-panel">
        <div class="no-print">
          <h2 class="panel-title">Quotation Document</h2>
          <div class="panel-sub">Official GST document & vendor-approved checkout</div>
        </div>
        <div id="quoteBox" style="flex:1;display:flex;flex-direction:column;"></div>
      </aside>
    </div>

    <!-- Product Catalog & Specification Matches -->
    <section id="store-catalog" class="no-print" style="padding-top:6px;">
      <div class="catalog-toolbar">
        <div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h2 id="catalogTitle" style="margin:0;font-size:19px;font-weight:700;">All Store Products (0)</h2>
            <button type="button" id="showAllBtn" class="hidden" style="font-size:12px;padding:4px 10px;color:#1d4ed8;background:#eff6ff;border-color:#bfdbfe;" onclick="clearSpecFilter()">Show All Products</button>
          </div>
          <div id="catalogSub" style="font-size:13px;color:#64748b;margin-top:3px;">Live store inventory · Every SKU displayed below before GST</div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <div id="catTabsWrap" class="cat-tabs hidden"></div>
          <input id="catalogFilter" oninput="renderCatalog()" placeholder="Filter by spec, model, SKU..." style="width:230px;" />
        </div>
      </div>
      <div id="catalogGrid" class="catalog-grid"></div>
    </section>
  </section>

  <!-- TAB 2: STORE OWNER SETUP (ADMIN) -->
  <section id="tabAdmin" class="hidden">
    <div id="pinGate" class="panel" style="max-width:440px;margin:40px auto;">
      <div style="background:#0f172a;color:#fff;padding:20px 24px;">
        <div style="font-size:11.5px;color:#cbd5e1;margin-bottom:4px;">PIN-Protected Owner Console</div>
        <h1 style="margin:0;font-size:20px;font-weight:700;">Store Owner Setup (Admin)</h1>
      </div>
      <div style="padding:24px;">
        <p style="margin:0 0 16px 0;font-size:13.5px;color:#475569;line-height:1.55;">
          Enter your store owner PIN (default: <span class="mono" style="font-weight:600;color:#0f172a;">1234</span>) to configure margins, upload your product dataset, and approve customer orders.
        </p>
        <form onsubmit="event.preventDefault(); unlockAdmin();" style="display:flex;flex-direction:column;gap:12px;">
          <div>
            <label for="pinInput">Admin PIN</label>
            <input id="pinInput" type="password" placeholder="Enter PIN" autocomplete="off" />
          </div>
          <div id="pinMsg" style="font-size:12.5px;color:#dc2626;font-weight:500;"></div>
          <button type="submit" class="dark" style="width:100%;padding:10px 16px;">Unlock Admin Panel</button>
        </form>
      </div>
    </div>

    <div id="adminPanel" class="hidden" style="display:flex;flex-direction:column;gap:22px;">
      <!-- Admin Metrics Strip -->
      <section class="panel">
        <div class="panel-header">
          <div>
            <h1 class="panel-title" style="font-size:18px;">Store Owner Setup & Inventory Console</h1>
            <div class="panel-sub">Changes saved here update the Customer AI Advisor immediately. Buy prices and margins stay strictly private.</div>
          </div>
          <button type="button" style="background:#f1f5f9;font-size:12px;" onclick="lockAdmin()">Lock Admin Panel</button>
        </div>
        <div class="admin-kpis">
          <div class="admin-kpi">
            <div class="admin-kpi-lbl">Uploaded SKUs</div>
            <div class="admin-kpi-val" id="kpiSkus">0</div>
          </div>
          <div class="admin-kpi">
            <div class="admin-kpi-lbl">Default Margin</div>
            <div class="admin-kpi-val" id="kpiMargin">10%</div>
          </div>
          <div class="admin-kpi">
            <div class="admin-kpi-lbl">GST Billing Rate</div>
            <div class="admin-kpi-val" id="kpiGst">18%</div>
          </div>
          <div class="admin-kpi">
            <div class="admin-kpi-lbl">Pending / Total Quotes</div>
            <div class="admin-kpi-val" id="kpiQuotes">0 / 0</div>
          </div>
        </div>
      </section>

      <!-- Store Config -->
      <section class="panel" style="padding:22px;">
        <h2 class="panel-title" style="margin-bottom:4px;">Store Identity & Tax Configuration</h2>
        <div class="panel-sub" style="margin-bottom:16px;">Live parameters used for customer banner display, margin fallback, GST computation, and quotation terms.</div>
        <div class="form-grid-2">
          <div><label for="cfgName">Store Name</label><input id="cfgName" placeholder="e.g., Sri Sai Computer World" /></div>
          <div><label for="cfgLoc">Store Location / GSTIN</label><input id="cfgLoc" placeholder="e.g., SP Road, Bengaluru · GSTIN 29ABCDE1234F1Z5" /></div>
        </div>
        <div class="form-grid-4">
          <div><label for="cfgMargin">Default Profit Margin %</label><input id="cfgMargin" type="number" step="0.1" value="10" /></div>
          <div><label for="cfgGst">GST Rate %</label><input id="cfgGst" type="number" step="0.1" value="18" /></div>
          <div><label for="cfgDays">Quote Validity Days</label><input id="cfgDays" type="number" value="3" /></div>
          <div><label for="cfgAdv">On-Demand Advance %</label><input id="cfgAdv" type="number" step="0.5" value="20" /></div>
        </div>
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
          <button type="button" class="primary" onclick="saveConfig()">Save Store Settings</button>
          <span id="cfgMsg" style="font-size:12.5px;font-weight:500;"></span>
        </div>
      </section>

      <!-- Dataset Upload & Preview -->
      <section class="panel" style="padding:22px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
          <div>
            <h2 class="panel-title">Inventory Dataset Upload (.csv or .xlsx)</h2>
            <div class="panel-sub">Required columns: <span class="mono">item_id, category, model_name, specs, buy_price, margin_percent</span> (optional: stock_status)</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <input id="invSearch" oninput="renderInvTable(adminInventoryCache)" placeholder="Search SKU or model..." style="width:200px;" />
            <a href="/api/admin/template" download="inventory_template.csv" style="text-decoration:none;">
              <button type="button" style="background:#f1f5f9;font-size:12px;">CSV Header Template</button>
            </a>
            <label style="margin:0;cursor:pointer;">
              <span style="display:inline-block;background:#0f172a;color:#fff;padding:8px 14px;border-radius:8px;font-size:12px;font-weight:600;">Upload Dataset</span>
              <input type="file" id="fileInput" accept=".csv,.xlsx,.xls" onchange="uploadDataset()" style="display:none;" />
            </label>
          </div>
        </div>
        <div id="uploadMsg" style="margin-bottom:12px;font-size:12.5px;font-weight:500;"></div>
        <div class="data-table-wrap"><table id="invTable" class="data-table"></table></div>
      </section>

      <!-- Quotes & Order Approvals -->
      <section class="panel" style="padding:22px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
          <div>
            <h2 class="panel-title">Quotes & Order Approvals (quotes_log.csv)</h2>
            <div class="panel-sub">Approve customer quotations before payment is unlocked</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <div id="quoteFilterTabs" class="cat-tabs"></div>
            <button type="button" style="background:#f1f5f9;font-size:12px;" onclick="refreshQuotes()">Refresh</button>
          </div>
        </div>
        <div class="data-table-wrap"><table id="quotesTable" class="data-table"></table></div>
      </section>
    </div>
  </section>
</main>

<footer class="no-print">
  <div class="footer-inner">
    <span id="footerBrand">Retail Quote AI · Live GST Quotation & Hardware Advisory</span>
    <div style="display:flex;gap:12px;align-items:center;">
      <button type="button" class="ghost" style="padding:0;font-size:12px;" onclick="showTab('customer')">Customer AI Advisor</button>
      <span>·</span>
      <button type="button" class="ghost" style="padding:0;font-size:12px;" onclick="showTab('admin')">Store Owner Setup (Admin)</button>
    </div>
  </div>
</footer>

<script>
let history = [];
let adminToken = "";
let currentQuote = null;
let dismissedQuoteId = null;
let quotePollTimer = null;
let isSending = false;
let hasDatasetGlobal = false;
let catalogItems = [];
let activeSpecMatches = null;
let lastSpecQuery = "";
let activeCategory = "All";
let selectedItemIds = [];
let adminInventoryCache = [];
let adminQuotesCache = [];
let activeQuoteFilter = "All";

function el(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.style.cssText = css;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function fmtInr(v) {
  return "₹" + Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function showTab(t) {
  document.getElementById("tabCustomer").classList.toggle("hidden", t !== "customer");
  document.getElementById("tabAdmin").classList.toggle("hidden", t !== "admin");
  const navAdv = document.getElementById("navAdvisor");
  const navAdm = document.getElementById("navAdmin");
  const sw = document.getElementById("workspaceSwitchBtn");
  if (navAdv) navAdv.classList.toggle("active", t === "customer");
  if (navAdm) navAdm.classList.toggle("active", t === "admin");
  if (sw) {
    sw.textContent = t === "customer" ? "Store Owner Setup (Admin)" : "Customer AI Advisor";
    sw.className = t === "customer" ? "dark" : "primary";
  }
  if (t === "customer") loadPublic();
}

function toggleWorkspace() {
  const isCustVisible = !document.getElementById("tabCustomer").classList.contains("hidden");
  showTab(isCustVisible ? "admin" : "customer");
}

function jumpTo(id) {
  showTab("customer");
  if (id === "top") { window.scrollTo({ top: 0, behavior: "smooth" }); return; }
  const target = document.getElementById(id);
  if (target) target.scrollIntoView({ behavior: "smooth" });
}

async function loadPublic() {
  const res = await fetch("/api/public");
  const d = await res.json();
  const brand = d.store_name || "Retail Quote AI";
  document.getElementById("brandTitle").textContent = brand;
  document.getElementById("footerBrand").textContent = brand + " · Live GST Quotation & Hardware Advisory";
  document.getElementById("storeBanner").textContent = d.store_name || "Computer Retail Storefront";
  document.getElementById("storeLoc").textContent = d.store_location_gstin || "Store location & GSTIN awaiting owner configuration";
  hasDatasetGlobal = d.item_count > 0;
  document.getElementById("heroCatalogCount").textContent = hasDatasetGlobal ? (d.item_count + " SKU" + (d.item_count === 1 ? "" : "s")) : "Awaiting upload";
  document.getElementById("heroGst").textContent = d.gst_rate_percent + "%";
  const vDays = d.quote_validity_days || 3;
  document.getElementById("heroValidity").textContent = vDays + " Day" + (vDays === 1 ? "" : "s");
  document.getElementById("heroUploadWrap").classList.toggle("hidden", hasDatasetGlobal);
  catalogItems = Array.isArray(d.catalog_items) ? d.catalog_items : [];
  renderCatalog();
  renderCurrentChatQuote(d.latest_quote);
  if (!history.length) renderChat();
}

function toggleSelect(itemId) {
  if (selectedItemIds.includes(itemId)) {
    selectedItemIds = selectedItemIds.filter(x => x !== itemId);
  } else {
    selectedItemIds = [...selectedItemIds, itemId];
  }
  updateSelectionBar();
  renderChat();
  renderCatalog();
}

function clearSelected() {
  selectedItemIds = [];
  updateSelectionBar();
  renderChat();
  renderCatalog();
}

function updateSelectionBar() {
  const bar = document.getElementById("selectionBar");
  bar.classList.toggle("hidden", selectedItemIds.length === 0);
  document.getElementById("selCount").textContent = String(selectedItemIds.length);
  document.getElementById("selIds").textContent = selectedItemIds.join(", ");
}

function sendSelectedGst() {
  if (!selectedItemIds.length) return;
  sendQuick("Calculate the GST-inclusive total for item IDs: " + selectedItemIds.join(", "));
}

function sendSelectedQuote() {
  if (!selectedItemIds.length) return;
  sendQuick("I want to generate an official quotation for item IDs: " + selectedItemIds.join(", ") + ". Please ask me for any details you need.");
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
  const tabsWrap = document.getElementById("catTabsWrap");
  const filterVal = (document.getElementById("catalogFilter").value || "").trim().toLowerCase();
  const isSpecFiltered = Array.isArray(activeSpecMatches) && activeSpecMatches.length > 0;
  const base = isSpecFiltered ? activeSpecMatches : catalogItems;

  const uniqueCats = Array.from(new Set(base.map(it => String(it.category || "").trim()).filter(Boolean)));
  const categories = ["All", ...uniqueCats];
  if (!categories.includes(activeCategory)) activeCategory = "All";

  tabsWrap.innerHTML = "";
  if (hasDatasetGlobal && categories.length > 2) {
    tabsWrap.classList.remove("hidden");
    categories.forEach(cat => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cat-tab" + (activeCategory === cat ? " active" : "");
      btn.textContent = cat;
      btn.onclick = () => { activeCategory = cat; renderCatalog(); };
      tabsWrap.appendChild(btn);
    });
  } else {
    tabsWrap.classList.add("hidden");
  }

  const catFiltered = activeCategory === "All"
    ? base
    : base.filter(it => String(it.category || "").trim().toLowerCase() === activeCategory.toLowerCase());
  const tokens = filterVal ? filterVal.split(/\\s+/).filter(Boolean) : [];
  const list = tokens.length
    ? catFiltered.filter(it => {
        const hay = (it.item_id + " " + it.category + " " + it.model_name + " " + it.specs + " " + it.stock_status).toLowerCase();
        return tokens.every(t => hay.includes(t));
      })
    : catFiltered;

  titleEl.textContent = isSpecFiltered
    ? "Products Matching Specifications (" + list.length + ")"
    : "All Store Products (" + list.length + ")";
  subEl.textContent = isSpecFiltered
    ? "Matching specs for \\"" + lastSpecQuery + "\\" · Prices Excl. GST"
    : "Live store inventory · Every SKU displayed below before GST";
  showAllBtn.classList.toggle("hidden", !isSpecFiltered);
  if (isSpecFiltered) showAllBtn.textContent = "Show All Products (" + catalogItems.length + ")";

  grid.innerHTML = "";
  if (!catalogItems.length) {
    const emptyBox = el("div", "grid-column:1/-1;background:#fff;border:1px dashed #cbd5e1;border-radius:16px;padding:36px 20px;text-align:center;");
    emptyBox.append(
      el("div", "font-weight:700;font-size:14px;color:#0f172a;margin-bottom:6px;", "No store catalog uploaded yet"),
      el("div", "font-size:12.5px;color:#64748b;margin-bottom:14px;", "Every SKU from your store dataset will appear here automatically once uploaded in Admin.")
    );
    const btn = el("button", "font-size:12px;", "Upload Catalog in Admin");
    btn.className = "dark";
    btn.onclick = () => showTab("admin");
    emptyBox.appendChild(btn);
    grid.appendChild(emptyBox);
    return;
  }
  if (!list.length) {
    grid.appendChild(el("div", "grid-column:1/-1;background:#fff;border:1px dashed #cbd5e1;border-radius:16px;padding:28px;text-align:center;color:#64748b;font-size:13px;", "No products match your filter."));
    return;
  }
  list.forEach(it => {
    const isSel = selectedItemIds.includes(it.item_id);
    const card = document.createElement("div");
    card.className = "sku-card" + (isSel ? " selected" : "");
    const top = el("div", "");
    const meta = el("div", "display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;margin-bottom:6px;");
    const sLow = String(it.stock_status || "").toLowerCase();
    const sColor = sLow.includes("out") ? "#b91c1c" : (sLow.includes("demand") || sLow.includes("order")) ? "#b45309" : "#15803d";
    const catSpan = el("span", "color:#64748b;font-weight:500;", it.category + " · ");
    catSpan.appendChild(el("span", "color:" + sColor + ";font-weight:600;", it.stock_status));
    meta.append(catSpan, el("span", "font-family:var(--font-mono);color:#64748b;", it.item_id));
    top.append(
      meta,
      el("div", "font-weight:700;font-size:15px;color:#0f172a;margin-bottom:8px;line-height:1.3;", it.model_name),
      el("div", "font-size:12px;color:#475569;line-height:1.45;padding-top:8px;border-top:1px solid #f1f5f9;", it.specs)
    );
    const bot = el("div", "display:flex;justify-content:space-between;align-items:center;gap:8px;border-top:1px solid #f1f5f9;padding-top:12px;");
    const priceWrap = el("div", "");
    priceWrap.append(
      el("div", "font-weight:700;font-size:15px;color:#0f172a;font-variant-numeric:tabular-nums;", fmtInr(it.selling_price)),
      el("div", "font-size:11px;color:#64748b;", "Before GST")
    );
    const btns = el("div", "display:flex;gap:6px;");
    const simBtn = el("button", "font-size:11.5px;padding:6px 10px;background:#f8fafc;", "Similar Specs");
    simBtn.onclick = () => sendQuick("Show products with the same specifications as " + it.model_name + " (" + it.specs + ") and calculate GST for " + it.item_id);
    const selBtn = el("button", "font-size:11.5px;padding:6px 12px;", isSel ? "✓ Selected" : "Select");
    selBtn.className = isSel ? "primary" : "dark";
    selBtn.onclick = () => toggleSelect(it.item_id);
    btns.append(simBtn, selBtn);
    bot.append(priceWrap, btns);
    card.append(top, bot);
    grid.appendChild(card);
  });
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
    const empty = el("div", "flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:36px 16px;border-top:1px solid #f1f5f9;");
    empty.append(
      el("div", "font-weight:700;font-size:13.5px;color:#1e293b;margin-bottom:6px;", "No quotation generated yet"),
      el("div", "font-size:12px;color:#64748b;line-height:1.55;max-width:260px;", "Select items from the catalog or advisor, then share your name and phone number. Your official quotation sheet will render here.")
    );
    box.appendChild(empty);
    return;
  }

  const sheet = document.createElement("div");
  sheet.className = "quote-sheet";
  const hdr = document.createElement("div");
  hdr.className = "quote-sheet-hdr";
  hdr.append(
    el("div", "font-size:10px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#94a3b8;", "Official Sales Quotation"),
    el("div", "margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid rgba(148,163,184,0.3);", "")
  );
  hdr.lastChild.className = "quote-sheet-id";
  hdr.lastChild.textContent = q.quote_id;
  hdr.append(
    el("div", "font-size:13.5px;font-weight:600;color:#fff;", q.store_name),
    el("div", "font-size:11px;color:#cbd5e1;margin-top:2px;", q.store_location_gstin)
  );
  sheet.appendChild(hdr);

  const body = document.createElement("div");
  body.className = "quote-sheet-body";
  const meta = el("div", "border-bottom:1px solid #e2e8f0;padding-bottom:10px;margin-bottom:12px;display:flex;flex-direction:column;gap:5px;");
  meta.append(
    el("div", "font-size:11px;color:#64748b;", "Issued: " + q.issued_at + " · Valid Until: " + q.valid_until + " (" + q.validity_days + "d)"),
    el("div", "font-weight:600;color:#0f172a;", q.customer_name + " · " + q.customer_phone)
  );
  const statusColor = q.status === "Approved" ? "#15803d" : q.status === "Paid" ? "#1d4ed8" : q.status === "Rejected" ? "#b91c1c" : "#b45309";
  const statusText = q.status === "Approved" ? "Vendor Approved · Ready for Payment" : q.status === "Paid" ? "Payment Completed" : q.status === "Rejected" ? "Declined by Vendor" : "Pending Vendor Approval";
  meta.append(el("div", "font-weight:700;color:" + statusColor + ";", "Order Status: " + statusText));
  if (q.approved_at) meta.append(el("div", "color:#64748b;font-size:11px;", "Approved At: " + q.approved_at));
  if (q.payment_ref) meta.append(el("div", "color:#1d4ed8;font-size:11px;font-weight:600;", "Payment Ref: " + q.payment_ref + " (" + (q.payment_method || "") + ")"));
  body.appendChild(meta);

  const tbl = el("table", "width:100%;border-collapse:collapse;margin-bottom:12px;font-size:11px;");
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  ["Hardware Item", "Qty", "Excl. GST"].forEach((h, i) => hr.appendChild(el("th", "border-bottom:1px solid #e2e8f0;padding:6px 4px;color:#64748b;" + (i > 0 ? "text-align:right;" : "text-align:left;"), h)));
  thead.appendChild(hr);
  tbl.appendChild(thead);
  const tbody = document.createElement("tbody");
  (q.items || []).forEach(it => {
    const tr = document.createElement("tr");
    const td1 = el("td", "padding:7px 4px;border-bottom:1px solid #f1f5f9;vertical-align:top;");
    td1.append(el("div", "font-weight:600;color:#0f172a;", it.model_name), el("div", "color:#64748b;", it.item_id + " · " + it.stock_status), el("div", "color:#64748b;", it.specs));
    const td2 = el("td", "padding:7px 4px;border-bottom:1px solid #f1f5f9;text-align:right;vertical-align:top;", it.quantity);
    const td3 = el("td", "padding:7px 4px;border-bottom:1px solid #f1f5f9;text-align:right;vertical-align:top;white-space:nowrap;font-weight:600;", fmtInr(it.line_total_excl_gst));
    tr.append(td1, td2, td3);
    tbody.appendChild(tr);
  });
  tbl.appendChild(tbody);
  body.appendChild(tbl);

  const totals = el("div", "border-top:1px solid #e2e8f0;padding-top:10px;");
  const addTot = (label, val, bold) => {
    const r = el("div", "display:flex;justify-content:space-between;margin-bottom:4px;" + (bold ? "font-weight:700;font-size:13.5px;border-top:1px solid #e2e8f0;padding-top:6px;margin-top:6px;color:#0f172a;" : "color:#475569;"));
    r.append(el("span", "", label), el("span", "font-family:var(--font-mono);", val));
    totals.appendChild(r);
  };
  addTot("Subtotal (Before GST)", fmtInr(q.subtotal_excl_gst));
  if (Number(q.discount_amount) > 0) addTot("Discount (" + Number(q.extra_discount_percent).toFixed(1) + "%)", "-" + fmtInr(q.discount_amount));
  addTot("Taxable Value", fmtInr(q.taxable_amount_excl_gst));
  addTot("GST (" + Number(q.gst_rate_percent).toFixed(1) + "%)", fmtInr(q.gst_amount));
  addTot("Grand Total (Incl. GST)", fmtInr(q.grand_total_incl_gst), true);
  body.appendChild(totals);
  body.appendChild(el("div", "margin-top:10px;padding-top:8px;border-top:1px solid #f1f5f9;color:#64748b;font-size:11px;line-height:1.45;", "On-Demand Advance (" + Number(q.advance_percent).toFixed(0) + "%): " + fmtInr(q.advance_amount) + ". All item prices are before GST."));
  sheet.appendChild(body);
  box.appendChild(sheet);

  const actions = el("div", "display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;");
  actions.className = "no-print";
  const printBtn = el("button", "flex:1;background:#f1f5f9;font-size:12px;", "Print / Save PDF");
  printBtn.onclick = () => window.print();
  actions.appendChild(printBtn);
  const openDoc = el("a", "text-decoration:none;", "");
  openDoc.href = "/api/quote-doc/" + encodeURIComponent(q.quote_id);
  openDoc.target = "_blank";
  openDoc.rel = "noopener noreferrer";
  openDoc.appendChild(el("button", "font-size:12px;", "Full View"));
  actions.appendChild(openDoc);
  if (q.status === "Pending Approval") {
    const chkBtn = el("button", "width:100%;font-size:12px;", "Check Approval");
    chkBtn.onclick = () => loadPublic();
    actions.appendChild(chkBtn);
  }
  box.appendChild(actions);

  const gate = el("div", "margin-top:12px;padding:12px;border-radius:10px;border:1px solid #e2e8f0;background:#f8fafc;");
  gate.className = "no-print";
  if (q.status === "Pending Approval") {
    gate.style.background = "rgba(254,243,199,0.55)";
    gate.style.borderColor = "#fde68a";
    gate.appendChild(el("div", "color:#92400e;margin-bottom:8px;font-size:12px;line-height:1.45;", "Awaiting vendor approval. Payment unlocks once the Store Owner approves this order in Admin."));
    const locked = el("button", "width:100%;background:#e2e8f0;color:#64748b;border-color:#e2e8f0;", "Proceed to Payment (Locked)");
    locked.disabled = true;
    gate.appendChild(locked);
  } else if (q.status === "Rejected") {
    gate.style.background = "#fef2f2";
    gate.style.borderColor = "#fecaca";
    gate.appendChild(el("div", "color:#b91c1c;margin-bottom:8px;font-size:12px;", "Declined by vendor. Ask the AI advisor for another configuration."));
    const locked = el("button", "width:100%;background:#e2e8f0;color:#64748b;border-color:#e2e8f0;", "Payment Unavailable");
    locked.disabled = true;
    gate.appendChild(locked);
  } else if (q.status === "Approved") {
    gate.style.background = "#ecfdf5";
    gate.style.borderColor = "#a7f3d0";
    gate.appendChild(el("div", "color:#065f46;font-weight:600;margin-bottom:8px;font-size:12px;", "Vendor approved this order. Select payment method to complete checkout:"));
    const sel = document.createElement("select");
    sel.style.marginBottom = "8px";
    [["UPI", "UPI (GPay / PhonePe / BHIM)"], ["Card", "Credit / Debit Card"], ["Bank Transfer", "NEFT / IMPS Bank Transfer"]].forEach(([val, lbl]) => {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = lbl;
      sel.appendChild(opt);
    });
    const payMsg = el("div", "color:#dc2626;font-size:12px;margin-bottom:6px;");
    const payBtn = el("button", "width:100%;", "Confirm & Pay " + fmtInr(q.grand_total_incl_gst));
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
      renderCurrentChatQuote(d.quote);
    };
    gate.append(sel, payMsg, payBtn);
  } else if (q.status === "Paid") {
    gate.style.background = "#eff6ff";
    gate.style.borderColor = "#bfdbfe";
    gate.appendChild(el("div", "color:#1e40af;font-weight:700;font-size:12px;", "Payment Confirmed · Ref " + q.payment_ref + " (" + q.payment_method + ")"));
  }
  box.appendChild(gate);
}

function renderCurrentChatQuote(q) {
  if (q && q.quote_id === dismissedQuoteId) {
    renderQuote(null);
    return;
  }
  if (q) dismissedQuoteId = null;
  renderQuote(q);
}

function appendFormattedInline(parent, text) {
  const re = /(\\*\\*[^*]+\\*\\*|`[^`]+`)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      const b = document.createElement("strong");
      b.textContent = tok.slice(2, -2);
      parent.appendChild(b);
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      const c = document.createElement("code");
      c.textContent = tok.slice(1, -1);
      parent.appendChild(c);
    }
    last = re.lastIndex;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function renderSafeMarkdown(container, content) {
  const lines = String(content || "").split(/\\r?\\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) { i++; continue; }
    if (/^[-*]\\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^[-*]\\s+/.test(lines[i].trim())) {
        const li = document.createElement("li");
        appendFormattedInline(li, lines[i].trim().replace(/^[-*]\\s+/, ""));
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }
    if (/^\\d+\\.\\s+/.test(line)) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\\d+\\.\\s+/.test(lines[i].trim())) {
        const li = document.createElement("li");
        appendFormattedInline(li, lines[i].trim().replace(/^\\d+\\.\\s+/, ""));
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }
    if (line.startsWith("|") && i + 1 < lines.length && /^\\|[\\s:-]+(\\|[\\s:-]+)+\\|?$/.test(lines[i + 1].trim())) {
      const parseRow = r => r.trim().replace(/^\\|/, "").replace(/\\|$/, "").split("|").map(c => c.trim());
      const headers = parseRow(line);
      i += 2;
      const tbl = document.createElement("table");
      const thead = document.createElement("thead");
      const thr = document.createElement("tr");
      headers.forEach(h => { const th = document.createElement("th"); appendFormattedInline(th, h); thr.appendChild(th); });
      thead.appendChild(thr);
      tbl.appendChild(thead);
      const tbody = document.createElement("tbody");
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        const tr = document.createElement("tr");
        const cells = parseRow(lines[i]);
        headers.forEach((_, ci) => { const td = document.createElement("td"); appendFormattedInline(td, cells[ci] || ""); tr.appendChild(td); });
        tbody.appendChild(tr);
        i++;
      }
      tbl.appendChild(tbody);
      container.appendChild(tbl);
      continue;
    }
    const p = document.createElement("p");
    appendFormattedInline(p, line);
    container.appendChild(p);
    i++;
  }
}

function resetChat() {
  if (currentQuote && currentQuote.quote_id) {
    dismissedQuoteId = currentQuote.quote_id;
  }
  history = [];
  selectedItemIds = [];
  activeSpecMatches = null;
  lastSpecQuery = "";
  updateSelectionBar();
  renderChat();
  renderCatalog();
  renderQuote(null);
}

function renderChat() {
  const log = document.getElementById("chatLog");
  document.getElementById("newChatBtn").classList.toggle("hidden", history.length === 0);
  log.innerHTML = "";
  if (!history.length && !isSending) {
    const empty = document.createElement("div");
    empty.className = "empty-advisor";
    empty.append(
      el("div", "", "AI"),
      el("h3", "", hasDatasetGlobal ? "How can we help configure your system today?" : "Store catalog is currently being updated"),
      el("p", "", hasDatasetGlobal
        ? "Describe your target specifications, use case, or budget below. Matching store inventory and exact GST calculations appear instantly."
        : "The store owner has not uploaded an inventory sheet yet. Switch to Store Owner Setup (Admin) to upload a .csv or .xlsx catalog.")
    );
    empty.children[0].className = "empty-icon";
    empty.children[1].className = "empty-title";
    empty.children[2].className = "empty-desc";
    const steps = document.createElement("div");
    steps.className = "steps-grid";
    [
      ["01 · Ask Specs", "Share your budget, processor, RAM, or PC build goal."],
      ["02 · Compare SKUs", "Review matching stock options and GST totals side by side."],
      ["03 · Official Quote", "Provide name & phone to generate an approved GST quotation."]
    ].forEach(([tag, desc]) => {
      const col = document.createElement("div");
      const t = el("div", "", tag); t.className = "step-tag";
      const d = el("p", "", desc); d.className = "step-text";
      col.append(t, d);
      steps.appendChild(col);
    });
    empty.appendChild(steps);
    log.appendChild(empty);
    return;
  }

  history.forEach((m, idx) => {
    if (m.role === "user") {
      const row = document.createElement("div");
      row.className = "msg-row-user";
      const bubble = document.createElement("div");
      bubble.className = "msg-user";
      bubble.textContent = m.content;
      row.appendChild(bubble);
      log.appendChild(row);
      return;
    }

    const bubble = document.createElement("div");
    bubble.className = "msg-assistant";
    if (m.isError) {
      bubble.style.borderColor = "#fecaca";
      bubble.style.background = "#fef2f2";
      bubble.style.color = "#b91c1c";
      bubble.textContent = m.content;
    } else {
      renderSafeMarkdown(bubble, m.content);
    }
    log.appendChild(bubble);

    if (Array.isArray(m.options) && m.options.length) {
      log.appendChild(el("div", "font-size:12px;font-weight:500;color:#64748b;margin-top:4px;", "Matching Store Options (" + m.options.length + ") · Prices Excl. GST"));
      const optWrap = el("div", "display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;");
      for (const opt of m.options) {
        const isSel = selectedItemIds.includes(opt.item_id);
        const card = el("div", "background:#fff;border:1px solid " + (isSel ? "#2563eb" : "#e2e8f0") + ";border-radius:12px;padding:12px;font-size:12px;display:flex;flex-direction:column;justify-content:space-between;gap:8px;");
        const top = el("div", "");
        top.append(
          el("div", "color:#64748b;margin-bottom:4px;", opt.category + " · " + opt.stock_status + " · " + opt.item_id),
          el("div", "font-weight:700;color:#0f172a;font-size:13.5px;margin-bottom:4px;", opt.model_name),
          el("div", "color:#475569;line-height:1.4;", opt.specs)
        );
        const foot = el("div", "display:flex;justify-content:space-between;align-items:center;border-top:1px solid #f1f5f9;padding-top:8px;");
        const pr = el("div", "");
        pr.append(el("div", "font-weight:700;color:#0f172a;", fmtInr(opt.selling_price)), el("div", "font-size:11px;color:#64748b;", "Before GST"));
        const btn = el("button", "font-size:11.5px;padding:5px 10px;", isSel ? "✓ Selected" : "Select Option");
        btn.className = isSel ? "primary" : "";
        btn.onclick = () => toggleSelect(opt.item_id);
        foot.append(pr, btn);
        card.append(top, foot);
        optWrap.appendChild(card);
      }
      log.appendChild(optWrap);
    }

    if (idx === history.length - 1 && Array.isArray(m.actions) && m.actions.length) {
      const actWrap = el("div", "display:flex;gap:6px;flex-wrap:wrap;");
      for (const act of m.actions) {
        const btn = el("button", "font-size:12px;padding:6px 10px;border-color:#bfdbfe;background:#fff;color:#1d4ed8;", act);
        btn.onclick = () => sendQuick(act);
        actWrap.appendChild(btn);
      }
      log.appendChild(actWrap);
    }
  });

  if (isSending) {
    log.appendChild(el("div", "align-self:flex-start;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:10px 14px;font-size:12px;font-weight:500;color:#475569;", "Checking live catalog & calculating GST pricing..."));
  }
  log.scrollTop = log.scrollHeight;
}

async function sendQuick(txt) {
  document.getElementById("chatInput").value = txt;
  await sendChat();
}

async function sendChat() {
  if (isSending) return;
  const inp = document.getElementById("chatInput");
  const msg = inp.value.trim();
  if (!msg) return;
  inp.value = "";
  const prev = history.filter(m => !m.isError).map(m => ({ role: m.role, content: m.content }));
  history.push({ role: "user", content: msg });
  isSending = true;
  document.getElementById("sendBtn").disabled = true;
  renderChat();
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: msg, history: prev })
    });
    const d = await res.json();
    if (!res.ok) {
      history.push({ role: "assistant", content: d.error || "Unable to reach the AI Sales Advisor.", isError: true });
    } else {
      const matched = d.matched_options || [];
      history.push({
        role: "assistant",
        content: d.reply || "Processed.",
        options: matched,
        actions: d.suggested_actions || []
      });
      if (matched.length) {
        activeSpecMatches = matched;
        lastSpecQuery = msg;
        activeCategory = "All";
        renderCatalog();
      }
      if (d.latest_quote) renderCurrentChatQuote(d.latest_quote);
    }
  } catch (err) {
    history.push({ role: "assistant", content: "Request failed. Please check that the server is running.", isError: true });
  } finally {
    isSending = false;
    document.getElementById("sendBtn").disabled = false;
    renderChat();
  }
}

async function unlockAdmin() {
  const pin = document.getElementById("pinInput").value;
  document.getElementById("pinMsg").textContent = "";
  const res = await fetch("/api/admin/unlock", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin })
  });
  const d = await res.json();
  if (!res.ok) { document.getElementById("pinMsg").textContent = d.error; return; }
  adminToken = d.token;
  document.getElementById("pinInput").value = "";
  document.getElementById("pinGate").classList.add("hidden");
  document.getElementById("adminPanel").classList.remove("hidden");
  await loadAdminState();
}

async function lockAdmin() {
  if (adminToken) {
    await fetch("/api/admin/lock", { method: "POST", headers: { "x-admin-token": adminToken } }).catch(() => {});
  }
  adminToken = "";
  document.getElementById("adminPanel").classList.add("hidden");
  document.getElementById("pinGate").classList.remove("hidden");
}

function updateAdminKpis(cfg, inv, quotes) {
  document.getElementById("kpiSkus").textContent = String((inv || []).length);
  document.getElementById("kpiMargin").textContent = (cfg ? cfg.default_margin_percent : 10) + "%";
  document.getElementById("kpiGst").textContent = (cfg ? cfg.gst_rate_percent : 18) + "%";
  const pending = (quotes || []).filter(q => (q.status || "Pending Approval") === "Pending Approval").length;
  document.getElementById("kpiQuotes").textContent = pending + " / " + (quotes || []).length;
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
  adminInventoryCache = d.inventory || [];
  adminQuotesCache = d.quotes || [];
  updateAdminKpis(d.config, adminInventoryCache, adminQuotesCache);
  renderInvTable(adminInventoryCache);
  renderQuotesTable(adminQuotesCache);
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
  if (!res.ok) {
    document.getElementById("cfgMsg").style.color = "#dc2626";
    document.getElementById("cfgMsg").textContent = d.error || "Failed to save settings.";
    return;
  }
  document.getElementById("cfgMsg").style.color = "#15803d";
  document.getElementById("cfgMsg").textContent = "Settings saved.";
  adminInventoryCache = d.inventory || [];
  updateAdminKpis(d.config, adminInventoryCache, adminQuotesCache);
  renderInvTable(adminInventoryCache);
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
    const msgEl = document.getElementById("uploadMsg");
    msgEl.style.color = res.ok ? "#15803d" : "#dc2626";
    msgEl.textContent = res.ok ? d.message : d.error;
    if (res.ok) {
      adminInventoryCache = d.inventory || [];
      document.getElementById("kpiSkus").textContent = String(adminInventoryCache.length);
      renderInvTable(adminInventoryCache);
      loadPublic();
    }
  };
  reader.readAsDataURL(file);
}

async function refreshQuotes() {
  const res = await fetch("/api/admin/quotes", { headers: { "x-admin-token": adminToken } });
  const d = await res.json();
  adminQuotesCache = d.quotes || [];
  const pending = adminQuotesCache.filter(q => (q.status || "Pending Approval") === "Pending Approval").length;
  document.getElementById("kpiQuotes").textContent = pending + " / " + adminQuotesCache.length;
  renderQuotesTable(adminQuotesCache);
}

function renderInvTable(rows) {
  const tbl = document.getElementById("invTable");
  tbl.innerHTML = "";
  const q = (document.getElementById("invSearch").value || "").trim().toLowerCase();
  const list = q
    ? (rows || []).filter(r => (r.item_id + " " + r.category + " " + r.model_name + " " + r.specs + " " + r.stock_status).toLowerCase().includes(q))
    : (rows || []);
  if (!list.length) {
    const tr = document.createElement("tr");
    tr.appendChild(el("td", "color:#64748b;text-align:center;padding:24px;", (rows && rows.length) ? "No inventory items match your search." : "No inventory uploaded yet."));
    tbl.appendChild(tr);
    return;
  }
  const hr = document.createElement("tr");
  [
    ["Item ID", false], ["Category", false], ["Model", false], ["Specs", false],
    ["Buy Price (Private)", true], ["Margin % (Private)", true], ["Selling Price (Excl. GST)", false], ["Stock Status", false]
  ].forEach(([h, priv]) => {
    const th = el("th", "", h);
    if (priv) th.className = "priv";
    hr.appendChild(th);
  });
  tbl.appendChild(hr);
  list.forEach(r => {
    const tr = document.createElement("tr");
    const buyTd = el("td", "font-family:var(--font-mono);", fmtInr(r.buy_price)); buyTd.className = "priv";
    const mrgTd = el("td", "font-family:var(--font-mono);", Number(r.effective_margin_percent).toFixed(1) + "%"); mrgTd.className = "priv";
    const sellTd = el("td", "font-family:var(--font-mono);font-weight:700;", fmtInr(r.selling_price));
    tr.append(
      el("td", "font-family:var(--font-mono);font-weight:600;white-space:nowrap;", r.item_id),
      el("td", "", r.category),
      el("td", "font-weight:600;", r.model_name),
      el("td", "color:#475569;", r.specs),
      buyTd,
      mrgTd,
      sellTd,
      el("td", "white-space:nowrap;", r.stock_status)
    );
    tbl.appendChild(tr);
  });
}

async function decideQuote(quoteId, action) {
  const res = await fetch("/api/admin/quotes/" + encodeURIComponent(quoteId) + "/" + action, {
    method: "POST",
    headers: { "x-admin-token": adminToken }
  });
  if (res.ok) { await refreshQuotes(); loadPublic(); }
}

function renderQuotesTable(rows) {
  const tabsWrap = document.getElementById("quoteFilterTabs");
  tabsWrap.innerHTML = "";
  ["All", "Pending Approval", "Approved", "Paid", "Rejected"].forEach(st => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cat-tab" + (activeQuoteFilter === st ? " active" : "");
    btn.textContent = st;
    btn.onclick = () => { activeQuoteFilter = st; renderQuotesTable(adminQuotesCache); };
    tabsWrap.appendChild(btn);
  });

  const tbl = document.getElementById("quotesTable");
  tbl.innerHTML = "";
  const list = activeQuoteFilter === "All"
    ? (rows || [])
    : (rows || []).filter(r => (r.status || "Pending Approval") === activeQuoteFilter);
  if (!list.length) {
    const tr = document.createElement("tr");
    tr.appendChild(el("td", "color:#64748b;text-align:center;padding:24px;", (rows && rows.length) ? ("No quotations with status \\"" + activeQuoteFilter + "\\".") : "No quotes logged yet."));
    tbl.appendChild(tr);
    return;
  }
  const hr = document.createElement("tr");
  ["Quote ID", "Customer", "Items", "Grand Total", "Valid Until", "Order Status", "Action"].forEach(h => hr.appendChild(el("th", "", h)));
  tbl.appendChild(hr);
  list.forEach(r => {
    const tr = document.createElement("tr");
    const status = r.status || "Pending Approval";
    const sColor = status === "Approved" ? "#15803d" : status === "Paid" ? "#1d4ed8" : status === "Rejected" ? "#b91c1c" : "#b45309";
    tr.append(
      el("td", "font-family:var(--font-mono);font-weight:600;white-space:nowrap;", r.quote_id),
      el("td", "", r.customer_name + " (" + r.customer_phone + ")"),
      el("td", "", r.items),
      el("td", "font-family:var(--font-mono);font-weight:600;white-space:nowrap;", fmtInr(r.grand_total)),
      el("td", "white-space:nowrap;", r.valid_until),
      el("td", "font-weight:600;color:" + sColor + ";", status + (r.payment_ref ? " · " + r.payment_ref : ""))
    );
    const actTd = document.createElement("td");
    const docLink = document.createElement("a");
    docLink.href = "/api/quote-doc/" + encodeURIComponent(r.quote_id);
    docLink.target = "_blank";
    docLink.rel = "noopener noreferrer";
    docLink.textContent = "View Document";
    docLink.style.cssText = "color:#1d4ed8;font-weight:600;text-decoration:none;margin-right:8px;";
    actTd.appendChild(docLink);
    if (status === "Pending Approval") {
      const appBtn = el("button", "background:#15803d;color:#fff;border-color:#15803d;padding:5px 10px;font-size:11.5px;margin-right:6px;", "Approve Order");
      appBtn.onclick = () => decideQuote(r.quote_id, "approve");
      const rejBtn = el("button", "color:#b91c1c;border-color:#fecaca;background:#fef2f2;padding:5px 10px;font-size:11.5px;", "Decline");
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
                    "quote_validity_days": cfg["quote_validity_days"],
                    "on_demand_advance_percent": cfg["on_demand_advance_percent"],
                    "item_count": len(inv),
                    "catalog_items": catalog_items,
                    "latest_quote": STORE.get_latest_quote(),
                },
            )
            return

        if parsed.path == "/api/admin/template":
            tpl = b"item_id,category,model_name,specs,buy_price,margin_percent,stock_status\n"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/csv; charset=utf-8")
            self.send_header("Content-Disposition", 'attachment; filename="inventory_template.csv"')
            self.send_header("Content-Length", str(len(tpl)))
            self.end_headers()
            self.wfile.write(tpl)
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

        if parsed.path == "/api/admin/lock":
            token = self.headers.get("x-admin-token", "").strip()
            if token:
                STORE.admin_tokens.discard(token)
            self._send_json(HTTPStatus.OK, {"unlocked": False})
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
            safe_id = "".join(ch for ch in quote_id if ch.isalnum() or ch in "-_")
            if not safe_id or safe_id != quote_id:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid quote ID."})
                return
            doc = STORE.get_quote_doc(safe_id)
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
            (QUOTES_DIR / f"{safe_id}.html").write_text(build_quote_html(doc), encoding="utf-8")
            _update_quote_log_fields(safe_id, {"status": "Paid", "payment_ref": pay_ref, "paid_at": now_str})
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
            safe_id = "".join(ch for ch in quote_id if ch.isalnum() or ch in "-_")
            if not safe_id or safe_id != quote_id:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid quote ID."})
                return
            doc = STORE.get_quote_doc(safe_id)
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
                _update_quote_log_fields(safe_id, {"status": "Approved", "approved_at": now_str})
            else:
                if doc.get("status") == "Paid":
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Cannot decline a paid order."})
                    return
                doc["status"] = "Rejected"
                _update_quote_log_fields(safe_id, {"status": "Rejected"})
            STORE.save_quote_doc(doc)
            QUOTES_DIR.mkdir(parents=True, exist_ok=True)
            (QUOTES_DIR / f"{safe_id}.html").write_text(build_quote_html(doc), encoding="utf-8")
            self._send_json(HTTPStatus.OK, {"quote": doc, "quotes": read_quotes_log()})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), RetailRequestHandler)
    print(f"Retail Quote AI (Gradio-Free Python Web UI) running at http://{HOST}:{PORT}")
    server.serve_forever()
