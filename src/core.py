"""Coupang Seller Guard core logic: policy, parsing, audit, compliance.

No third-party dependencies. All money/date handling is deterministic.
Policy facts verified 2026-12-17 against Coupang Developer Center notice
"Change in Listing Product Quantity Limit Policy" (effective 2026-12-14).
"""
from __future__ import annotations

import base64
import csv
import io
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any

KST = timezone(timedelta(hours=9))

POLICY = {
    "effective_date": "2026-12-14",
    "source": "Coupang Developer Center notice: Change in Listing Product Quantity Limit Policy",
    "weekly_new_option_limit_default": 1000,
    "weekly_note": "Adjusted by last-90-day sales history and conversion rate.",
    "cumulative_tiers": [
        {"min_gmv_90d_krw": 60_000_000, "min_sales_90d": 1000, "limit": 500_000},
        {"min_gmv_90d_krw": 20_000_000, "min_sales_90d": 400, "limit": 200_000},
        {"min_gmv_90d_krw": 10_000_000, "min_sales_90d": 200, "limit": 100_000},
        {"min_gmv_90d_krw": 5_000_000, "min_sales_90d": 100, "limit": 50_000},
        {"min_gmv_90d_krw": 0, "min_sales_90d": 0, "limit": 10_000},
    ],
    "counted_statuses": ["판매중", "판매중지", "승인대기", "품절"],
    "counting_unit": "option ID (VI); a product with 3 colors x 4 sizes counts as 12",
    "grace_period_days": 30,
    "deletion_rule": (
        "After the 30-day grace period, items with no sales in the last 13 months "
        "may be deleted up to the excess quantity, oldest modification date first."
    ),
    "review_cycle": "Limits are recalculated in the first week of every month from the last 90 days.",
    "thumbnail_rule": {
        "effective": "2026-11-19 (enforcement strengthened)",
        "rule": "No text, logos, or promotional copy on the representative (thumbnail) image.",
        "note": "Verify current WING notice before relying on this date; enforcement details change.",
    },
}

HEADER_MAP: dict[str, list[str]] = {
    "product_id": ["product_id", "등록상품ID", "업체상품코드", "상품ID", "노출상품ID", "등록 상품 ID"],
    "name": ["name", "등록상품명", "상품명", "노출상품명"],
    "status": ["status", "판매상태", "상품상태", "승인상태"],
    "options_count": ["options_count", "옵션수", "옵션 개수", "등록옵션수", "옵션 수"],
    "last_sold_date": ["last_sold_date", "마지막판매일", "최근판매일", "최종판매일"],
    "registered_date": ["registered_date", "등록일", "최초등록일", "상품등록일"],
    "modified_date": ["modified_date", "최종수정일", "수정일"],
    "sales_90d": ["sales_90d", "90일판매수량", "최근90일판매량", "90일 판매수량"],
    "revenue_90d": ["revenue_90d", "90일매출", "최근90일매출", "90일 매출"],
    "has_text_on_thumb": ["has_text_on_thumb", "대표이미지문구여부", "대표이미지 문구 여부"],
}
_REVERSE = {alias.strip().lower(): field for field, aliases in HEADER_MAP.items() for alias in aliases}

ZOMBIE_STATUSES = {"품절", "판매중지", "일시품절", "판매 중지", "paused", "out_of_stock", "out of stock"}


def _num(v: Any, default: float = 0.0) -> float:
    if v is None or v == "":
        return default
    if isinstance(v, (int, float)):
        return float(v)
    s = re.sub(r"[^0-9.\-]", "", str(v).replace(",", ""))
    try:
        return float(s) if s not in ("", "-", ".") else default
    except ValueError:
        return default


def _bool(v: Any) -> bool:
    if isinstance(v, bool):
        return v
    return str(v).strip().lower() in {"true", "1", "y", "yes", "예", "있음", "o"}


def _date(v: Any) -> date | None:
    if not v:
        return None
    if isinstance(v, date) and not isinstance(v, datetime):
        return v
    s = str(v).strip()
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%Y-%m-%d %H:%M:%S", "%Y%m%d"):
        try:
            return datetime.strptime(s[:19] if " " in fmt else s[:10], fmt).date()
        except ValueError:
            continue
    m = re.match(r"(\d{4})[-./](\d{1,2})[-./](\d{1,2})", s)
    if m:
        try:
            return date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        except ValueError:
            return None
    return None


def minus_months(d: date, months: int) -> date:
    y, m = d.year, d.month - months
    while m <= 0:
        m += 12
        y -= 1
    # clamp day to month length
    import calendar

    day = min(d.day, calendar.monthrange(y, m)[1])
    return date(y, m, day)


def normalize_product(raw: dict[str, Any]) -> dict[str, Any]:
    p: dict[str, Any] = {}
    for k, v in raw.items():
        field = _REVERSE.get(str(k).strip().lower(), str(k).strip())
        if field not in p or p[field] in (None, ""):
            p[field] = v
    return {
        "product_id": str(p.get("product_id") or "").strip(),
        "name": str(p.get("name") or "").strip(),
        "status": str(p.get("status") or "").strip(),
        "options_count": int(_num(p.get("options_count"), 0)) or None,
        "last_sold_date": _date(p.get("last_sold_date")),
        "registered_date": _date(p.get("registered_date")),
        "modified_date": _date(p.get("modified_date")),
        "sales_90d": int(_num(p.get("sales_90d"), 0)),
        "revenue_90d": int(_num(p.get("revenue_90d"), 0)),
        "has_text_on_thumb": _bool(p.get("has_text_on_thumb")),
    }


def decode_csv_bytes(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp949", "euc-kr"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("cp949", errors="replace")


def parse_csv_text(text: str) -> list[dict[str, Any]]:
    sample = text[:4096]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",\t;")
    except csv.Error:
        dialect = csv.excel
    reader = csv.DictReader(io.StringIO(text), dialect=dialect)
    return [dict(row) for row in reader if any((v or "").strip() for v in row.values() if v is not None)]


def extract_products(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Accept {products:[...]}, {csv_text}, or {csv_base64} (CP949/UTF-8)."""
    if isinstance(payload.get("products"), list):
        rows = payload["products"]
    elif payload.get("csv_base64"):
        rows = parse_csv_text(decode_csv_bytes(base64.b64decode(payload["csv_base64"])))
    elif payload.get("csv_text"):
        rows = parse_csv_text(str(payload["csv_text"]))
    else:
        raise ValueError("Provide one of: products (array), csv_text, csv_base64")
    products = [normalize_product(r) for r in rows if isinstance(r, dict)]

    # Option-row exports: no options_count column, one row per option.
    if products and all(p["options_count"] is None for p in products):
        grouped: dict[str, dict[str, Any]] = {}
        for p in products:
            key = p["product_id"] or f"row-{len(grouped)}"
            if key in grouped:
                g = grouped[key]
                g["options_count"] += 1
                g["sales_90d"] = max(g["sales_90d"], p["sales_90d"])
                g["has_text_on_thumb"] = g["has_text_on_thumb"] or p["has_text_on_thumb"]
                if p["last_sold_date"] and (not g["last_sold_date"] or p["last_sold_date"] > g["last_sold_date"]):
                    g["last_sold_date"] = p["last_sold_date"]
            else:
                p = dict(p)
                p["options_count"] = 1
                grouped[key] = p
        products = list(grouped.values())
    for p in products:
        if not p["options_count"]:
            p["options_count"] = 1
    return products


def tier_limit(payload: dict[str, Any]) -> int:
    if payload.get("tier_limit"):
        return int(_num(payload["tier_limit"]))
    gmv = _num(payload.get("gmv_90d_krw") or payload.get("revenue_90d_total"))
    sales = _num(payload.get("sales_90d_total"))
    for tier in POLICY["cumulative_tiers"]:
        if gmv >= tier["min_gmv_90d_krw"] or sales >= tier["min_sales_90d"]:
            # lowest tier matches everything; only return it as fallback
            if tier["limit"] == 10_000 and (gmv or sales):
                return 10_000
            if tier["limit"] != 10_000:
                return tier["limit"]
    return 10_000


def classify(p: dict[str, Any], reference: date) -> tuple[str, list[str]]:
    cutoff = minus_months(reference, 13)
    reasons: list[str] = []
    critical = False
    if p["last_sold_date"] and p["last_sold_date"] <= cutoff:
        critical = True
        reasons.append(f"마지막 판매일 {p['last_sold_date']} — 13개월 이상 미판매 (자동삭제 대상)")
    elif not p["last_sold_date"] and p["registered_date"] and p["registered_date"] <= cutoff:
        critical = True
        reasons.append(f"판매 기록 없음 + 등록일 {p['registered_date']} — 13개월 경과 (자동삭제 대상)")
    if p["has_text_on_thumb"]:
        reasons.append("대표이미지 문구/로고 단속 위험")
    if critical:
        return "critical", reasons
    if p["status"].strip().lower() in ZOMBIE_STATUSES or p["status"].strip() in ZOMBIE_STATUSES:
        reasons.append(f"상태 '{p['status']}' — 한도에 포함되는 좀비 옵션")
        return "zombie", reasons
    if p["options_count"] >= 20 and p["sales_90d"] == 0:
        reasons.append(f"옵션 {p['options_count']}개 + 최근 90일 판매 0 — 옵션 축소/통합 권장")
        return "heavy", reasons
    return "ok", reasons


ACTION = {
    "critical": "즉시 삭제 권장 (자동삭제 대상)",
    "zombie": "미판매 품절/중지 정리",
    "heavy": "미판매 옵션 축소/통합",
    "ok": "정상 유지",
}


def audit(payload: dict[str, Any]) -> dict[str, Any]:
    reference = _date(payload.get("reference_date")) or datetime.now(KST).date()
    products = extract_products(payload)
    limit = tier_limit(payload)
    items = []
    counts = {"critical": 0, "zombie": 0, "heavy": 0, "ok": 0}
    options_by_class = dict(counts)
    total_options = 0
    for p in products:
        cls, reasons = classify(p, reference)
        counts[cls] += 1
        options_by_class[cls] += p["options_count"]
        total_options += p["options_count"]
        items.append(
            {
                "product_id": p["product_id"],
                "name": p["name"],
                "status": p["status"],
                "options_count": p["options_count"],
                "last_sold_date": p["last_sold_date"].isoformat() if p["last_sold_date"] else None,
                "sales_90d": p["sales_90d"],
                "has_text_on_thumb": p["has_text_on_thumb"],
                "class": cls,
                "action": ACTION[cls],
                "reasons": reasons,
            }
        )
    order = {"critical": 0, "zombie": 1, "heavy": 2, "ok": 3}
    items.sort(key=lambda x: (order[x["class"]], -x["options_count"]))
    cleanup_options = options_by_class["critical"] + options_by_class["zombie"]
    over_by = max(0, total_options - limit)
    return {
        "reference_date": reference.isoformat(),
        "tier_limit": limit,
        "weekly_new_option_limit_default": POLICY["weekly_new_option_limit_default"],
        "total_products": len(products),
        "total_options": total_options,
        "usage_pct": round(total_options / limit * 100, 2) if limit else None,
        "over_by_options": over_by,
        "at_risk": over_by > 0,
        "counts": counts,
        "options_by_class": options_by_class,
        "cleanup_candidate_options": cleanup_options,
        "projected_options_after_cleanup": total_options - cleanup_options,
        "projected_usage_pct_after_cleanup": round((total_options - cleanup_options) / limit * 100, 2) if limit else None,
        "thumbnail_risk_products": sum(1 for i in items if i["has_text_on_thumb"]),
        "items": items,
        "policy_effective_date": POLICY["effective_date"],
    }


PROMO_WORDS = ["최저가", "무료배송", "1위", "할인", "특가", "세일", "sale", "best", "인기", "추천", "품절임박", "한정"]


def compliance_check(payload: dict[str, Any]) -> dict[str, Any]:
    raw_items = payload.get("products") or ([payload["product"]] if payload.get("product") else [payload])
    results = []
    for raw in raw_items:
        p = normalize_product(raw if isinstance(raw, dict) else {})
        score = 0
        issues: list[dict[str, str]] = []
        if p["has_text_on_thumb"]:
            score += 50
            issues.append({"severity": "critical", "issue": "대표이미지에 문구/로고 있음", "fix": "글자·로고 없는 순백 배경 대표이미지로 교체"})
        name = p["name"]
        if not name:
            score += 20
            issues.append({"severity": "warning", "issue": "상품명 없음", "fix": "브랜드+상품명+핵심 스펙 순으로 작성"})
        hits = [w for w in PROMO_WORDS if w.lower() in name.lower()]
        if hits:
            score += min(30, 10 * len(hits))
            issues.append({"severity": "warning", "issue": f"상품명에 홍보성 표현: {', '.join(hits)}", "fix": "홍보 문구 제거, 검색 키워드는 속성/태그로 이동"})
        if len(name) > 100:
            score += 10
            issues.append({"severity": "info", "issue": f"상품명 {len(name)}자 — 과도하게 김", "fix": "핵심 키워드 중심으로 100자 이내로 축약"})
        if (p["options_count"] or 1) >= 50:
            score += 15
            issues.append({"severity": "warning", "issue": f"옵션 {p['options_count']}개 — 누적 한도 소모 큼", "fix": "미판매 옵션 통합/삭제 검토"})
        if p["status"].strip() in ZOMBIE_STATUSES:
            score += 10
            issues.append({"severity": "info", "issue": f"상태 '{p['status']}'도 누적 한도에 포함됨", "fix": "재판매 계획 없으면 삭제"})
        score = min(score, 100)
        level = "high" if score >= 50 else "medium" if score >= 20 else "low"
        results.append(
            {"product_id": p["product_id"], "name": name, "risk_score": score, "risk_level": level, "issues": issues}
        )
    return {"checked": len(results), "results": results, "policy_effective_date": POLICY["effective_date"]}


def cleanup_rows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Rows for WING cleanup export, from audit items or a fresh audit."""
    classes = payload.get("classes") or ["critical", "zombie"]
    if isinstance(payload.get("items"), list):
        items = payload["items"]
    else:
        items = audit(payload)["items"]
    return [i for i in items if i.get("class") in classes]


def rows_to_csv(rows: list[dict[str, Any]]) -> bytes:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["등록상품ID", "등록상품명", "판매상태", "옵션수", "마지막판매일", "분류", "조치", "사유"])
    for r in rows:
        w.writerow(
            [
                r.get("product_id", ""),
                r.get("name", ""),
                r.get("status", ""),
                r.get("options_count", ""),
                r.get("last_sold_date") or "",
                r.get("class", ""),
                r.get("action", ""),
                "; ".join(r.get("reasons") or []),
            ]
        )
    return buf.getvalue().encode("utf-8-sig")  # BOM so Excel/WING opens Korean correctly
