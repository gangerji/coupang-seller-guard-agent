"""MCP server (stdio, JSON-RPC 2.0) exposing the 4 Coupang Seller Guard tools.

Local MCP calls are unmetered; paid metering happens on the HTTP x402 API
or via Apify Pay-Per-Event when hosted there.
Run: python3 src/mcp_server.py
"""
from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from core import POLICY, audit, cleanup_rows, compliance_check, rows_to_csv  # noqa: E402
from xlsx import rows_to_xlsx  # noqa: E402

TOOLS = [
    {
        "name": "get_coupang_policy_rules",
        "description": "2026-12 Coupang option-limit / 13-month unsold deletion / thumbnail policy rules JSON. Free.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "audit_coupang_catalog",
        "description": "Audit a Coupang catalog: option-limit usage, critical (13-month unsold), zombie (paused/out-of-stock), heavy options. Accepts products array, csv_text, or csv_base64 (CP949/UTF-8 WING export).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "tier_limit": {"type": "integer", "description": "Cumulative option limit: 10000/50000/100000/200000/500000"},
                "reference_date": {"type": "string", "description": "YYYY-MM-DD, default today KST"},
                "products": {"type": "array", "items": {"type": "object"}},
                "csv_text": {"type": "string"},
                "csv_base64": {"type": "string"},
            },
        },
    },
    {
        "name": "generate_wing_cleanup_file",
        "description": "Generate WING bulk-cleanup CSV (UTF-8 BOM) or XLSX as base64 from audit items/products.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "format": {"type": "string", "enum": ["csv", "xlsx"], "default": "csv"},
                "classes": {"type": "array", "items": {"type": "string"}, "default": ["critical", "zombie"]},
                "items": {"type": "array", "items": {"type": "object"}},
                "products": {"type": "array", "items": {"type": "object"}},
                "tier_limit": {"type": "integer"},
            },
        },
    },
    {
        "name": "check_listing_compliance",
        "description": "Risk-score a listing against 2026-11/12 Coupang enforcement: thumbnail text/logo, promo words, option bloat.",
        "inputSchema": {
            "type": "object",
            "properties": {"product": {"type": "object"}, "products": {"type": "array", "items": {"type": "object"}}},
        },
    },
]


def call_tool(name: str, args: dict):
    if name == "get_coupang_policy_rules":
        return POLICY
    if name == "audit_coupang_catalog":
        return audit(args)
    if name == "check_listing_compliance":
        return compliance_check(args)
    if name == "generate_wing_cleanup_file":
        rows = cleanup_rows(args)
        fmt = str(args.get("format", "csv")).lower()
        data = rows_to_xlsx(rows) if fmt == "xlsx" else rows_to_csv(rows)
        return {"filename": f"wing_cleanup.{fmt}", "rows": len(rows),
                "content_base64": base64.b64encode(data).decode()}
    raise ValueError(f"unknown tool: {name}")


def handle(msg: dict) -> dict | None:
    method, mid = msg.get("method"), msg.get("id")
    if method == "initialize":
        result = {
            "protocolVersion": msg.get("params", {}).get("protocolVersion", "2024-11-05"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "coupang-seller-guard", "version": "1.0.0"},
        }
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = msg.get("params", {})
        try:
            out = call_tool(params.get("name", ""), params.get("arguments") or {})
            result = {"content": [{"type": "text", "text": json.dumps(out, ensure_ascii=False)}], "isError": False}
        except Exception as e:
            result = {"content": [{"type": "text", "text": f"error: {e}"}], "isError": True}
    elif method and method.startswith("notifications/"):
        return None
    else:
        if mid is None:
            return None
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    if mid is None:
        return None
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            resp = handle(json.loads(line))
        except ValueError:
            resp = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
