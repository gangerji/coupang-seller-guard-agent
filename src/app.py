"""Coupang Seller Guard HTTP API with x402 payment gate.

Run:  PAY_TO_ADDRESS=0x... X402_SANDBOX=true python3 src/app.py
Env:
  PORT              default 8080
  PAY_TO_ADDRESS    Base wallet receiving USDC (never hardcode)
  X402_SANDBOX      "true" accepts header X-PAYMENT: test-paid
  X402_ENABLED      "false" disables the payment gate (local dev only)
  FACILITATOR_URL   x402 facilitator base URL for /verify + /settle
  PUBLIC_BASE_URL   public origin used in discovery files
"""
from __future__ import annotations

import base64
import json
import os
import sys
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from core import POLICY, audit, cleanup_rows, compliance_check, rows_to_csv  # noqa: E402
from xlsx import rows_to_xlsx  # noqa: E402

USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
PRICES = {"/v1/audit": 20_000, "/v1/cleanup-export": 10_000, "/v1/compliance-check": 10_000}  # USDC atomic (6dp)
DESCRIPTIONS = {
    "/v1/audit": "Coupang catalog audit: option-limit usage, 13-month unsold, zombie options ($0.02)",
    "/v1/cleanup-export": "WING cleanup file generation, CSV/XLSX ($0.01)",
    "/v1/compliance-check": "Listing compliance risk check incl. thumbnail text rule ($0.01)",
}


def pay_to() -> str:
    return os.environ.get("PAY_TO_ADDRESS", "")


def accepts(path: str) -> list[dict]:
    return [
        {
            "scheme": "exact",
            "network": "base-mainnet",
            "maxAmountRequired": str(PRICES[path]),
            "resource": path,
            "description": DESCRIPTIONS[path],
            "mimeType": "application/json",
            "payTo": pay_to(),
            "maxTimeoutSeconds": 60,
            "asset": USDC_BASE,
            "extra": {"name": "USD Coin", "version": "2", "chainId": 8453},
        }
    ]


def payment_ok(handler: BaseHTTPRequestHandler, path: str) -> tuple[bool, str]:
    if os.environ.get("X402_ENABLED", "true").lower() == "false":
        return True, "disabled"
    header = handler.headers.get("PAYMENT-SIGNATURE") or handler.headers.get("X-PAYMENT") or ""
    if not header:
        return False, "payment required"
    if os.environ.get("X402_SANDBOX", "").lower() == "true":
        return (header.strip() == "test-paid"), "sandbox"
    facilitator = os.environ.get("FACILITATOR_URL", "").rstrip("/")
    if not facilitator:
        return False, "FACILITATOR_URL not configured; cannot verify payment"
    payload = json.dumps(
        {"paymentPayload": header, "paymentRequirements": accepts(path)[0]}
    ).encode()
    try:
        for step in ("verify", "settle"):
            req = urllib.request.Request(
                f"{facilitator}/{step}", data=payload, headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                body = json.loads(resp.read().decode())
            if step == "verify" and not body.get("isValid", False):
                return False, f"facilitator rejected payment: {body.get('invalidReason', 'unknown')}"
        return True, "facilitator"
    except Exception as e:  # network/parse errors must not silently pass
        return False, f"facilitator error: {e}"


LLMS_TXT = """# Coupang Seller Guard Agent API

Diagnoses Coupang (Korea) seller catalogs against the 2026-12-14 listing
quantity limit policy: cumulative option limits (10,000-500,000 by tier),
weekly 1,000 new options, 13-month unsold auto-deletion, zombie
(paused/out-of-stock) options counting toward the limit, and the
representative-image text/logo enforcement.

## Endpoints
- GET /v1/policy — free. Policy rules JSON.
- POST /v1/audit — $0.02 USDC via x402 (Base). Body: {"tier_limit":10000,
  "reference_date":"2026-12-17","products":[{product_id,name,status,
  options_count,last_sold_date,sales_90d,has_text_on_thumb}]} or
  {"csv_base64":"..."} (CP949 or UTF-8 WING export). Returns usage %,
  per-class counts (critical/zombie/heavy/ok) and sorted items with actions.
- POST /v1/cleanup-export — $0.01. Body: audit items or products +
  {"format":"csv"|"xlsx","classes":["critical","zombie"]}.
  Returns base64 file (UTF-8 BOM CSV / XLSX) for WING bulk cleanup.
- POST /v1/compliance-check — $0.01. Body: {"product":{name,
  options_count,has_text_on_thumb,status}}. Returns risk score 0-100,
  issues and fixes.

## Payment
x402 exact scheme, USDC on Base (eip155:8453). Unpaid requests return
HTTP 402 with an `accepts` array. Discovery: /.well-known/x402
MCP: tools get_coupang_policy_rules, audit_coupang_catalog,
generate_wing_cleanup_file, check_listing_compliance.
"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # keep stdout clean
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send(self, code: int, body: bytes, content_type: str = "application/json"):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, obj) -> None:
        self._send(code, json.dumps(obj, ensure_ascii=False).encode())

    def do_GET(self):
        path = self.path.split("?")[0]
        base = os.environ.get("PUBLIC_BASE_URL", "")
        if path in ("/", "/health"):
            return self._json(200, {"service": "coupang-seller-guard", "ok": True, "policy_effective_date": POLICY["effective_date"]})
        if path == "/v1/policy":
            return self._json(200, POLICY)
        if path == "/.well-known/x402":
            return self._json(
                200,
                {
                    "x402Version": 1,
                    "resources": [
                        {"resource": f"{base}{p}", "method": "POST", "accepts": accepts(p)} for p in PRICES
                    ],
                    "free": [{"resource": f"{base}/v1/policy", "method": "GET"}],
                },
            )
        if path == "/.well-known/agent-card.json":
            return self._json(
                200,
                {
                    "name": "Coupang Seller Guard",
                    "description": "Coupang catalog audit API/MCP: option limits, 13-month unsold deletion risk, zombie options, thumbnail compliance.",
                    "url": base or "/",
                    "version": "1.0.0",
                    "capabilities": list(DESCRIPTIONS) + ["/v1/policy"],
                    "mcp": {"transport": "stdio", "command": "python3 src/mcp_server.py",
                            "tools": ["get_coupang_policy_rules", "audit_coupang_catalog",
                                      "generate_wing_cleanup_file", "check_listing_compliance"]},
                    "payment": {"protocol": "x402", "network": "base-mainnet", "asset": "USDC"},
                },
            )
        if path == "/llms.txt":
            return self._send(200, LLMS_TXT.encode(), "text/plain; charset=utf-8")
        return self._json(404, {"error": "not found", "path": path})

    def do_POST(self):
        path = self.path.split("?")[0]
        if path not in PRICES:
            return self._json(404, {"error": "not found", "path": path})
        ok, why = payment_ok(self, path)
        if not ok:
            return self._json(
                402,
                {"x402Version": 1, "error": why, "accepts": accepts(path)},
            )
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode("utf-8")) if raw.strip() else {}
        except (ValueError, UnicodeDecodeError):
            # Raw CSV body support for /v1/audit
            from core import decode_csv_bytes

            payload = {"csv_text": decode_csv_bytes(raw)}
        try:
            if path == "/v1/audit":
                return self._json(200, audit(payload))
            if path == "/v1/compliance-check":
                return self._json(200, compliance_check(payload))
            # cleanup-export
            rows = cleanup_rows(payload)
            fmt = str(payload.get("format", "csv")).lower()
            if fmt == "xlsx":
                data, ctype, fname = rows_to_xlsx(rows), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "wing_cleanup.xlsx"
            else:
                data, ctype, fname = rows_to_csv(rows), "text/csv; charset=utf-8", "wing_cleanup.csv"
            if "download=1" in self.path:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                return self.wfile.write(data)
            return self._json(
                200,
                {"filename": fname, "content_type": ctype, "rows": len(rows),
                 "content_base64": base64.b64encode(data).decode()},
            )
        except (ValueError, KeyError) as e:
            return self._json(400, {"error": str(e)})


def main():
    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"coupang-seller-guard listening on :{port} sandbox={os.environ.get('X402_SANDBOX')} payTo={'set' if pay_to() else 'UNSET'}")
    server.serve_forever()


if __name__ == "__main__":
    main()
