// Coupang Seller Guard — Cloudflare Worker (single file, no dependencies)
// Deploy: Cloudflare dashboard → Workers & Pages → Create → paste this file → Deploy.
// Env vars (Settings → Variables): PAY_TO_ADDRESS (Base wallet for USDC, required),
//   FACILITATOR_URL (required in production), X402_NETWORK (default base-mainnet),
//   PUBLIC_BASE_URL (absolute HTTPS base for discovery docs),
//   X402_SANDBOX="true" (dev only; default false = real payments, fail-closed).
// Policy verified 2026-12-17 against Coupang Developer Center notice
// "Change in Listing Product Quantity Limit Policy" (effective 2026-12-14).

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PRICES = { "/v1/audit": 20000, "/v1/cleanup-export": 10000, "/v1/compliance-check": 10000 }; // USDC atomic (6dp)
const DESCRIPTIONS = {
  "/v1/audit": "Coupang catalog audit: option-limit usage, 13-month unsold, zombie options ($0.02)",
  "/v1/cleanup-export": "WING cleanup file generation, CSV ($0.01)",
  "/v1/compliance-check": "Listing compliance risk check incl. thumbnail text rule ($0.01)",
};


const SCHEMAS = {
  "/v1/audit": {
    input: { type: "object", properties: {
      tier_limit: { type: "integer", example: 10000 },
      reference_date: { type: "string", example: "2026-12-17" },
      products: { type: "array", items: { type: "object", properties: {
        product_id: { type: "string" }, name: { type: "string" }, status: { type: "string" },
        options_count: { type: "integer" }, last_sold_date: { type: "string" },
        sales_90d: { type: "integer" }, has_text_on_thumb: { type: "boolean" } } } },
      csv_base64: { type: "string", description: "Base64 WING export (CP949 or UTF-8)" },
      csv_text: { type: "string" } } },
    output: { type: "object", properties: {
      total_options: { type: "integer" }, usage_pct: { type: "number" },
      counts: { type: "object" }, cleanup_candidate_options: { type: "integer" },
      items: { type: "array" } } },
  },
  "/v1/cleanup-export": {
    input: { type: "object", properties: {
      items: { type: "array" }, products: { type: "array" },
      classes: { type: "array", items: { type: "string" }, example: ["critical", "zombie"] } } },
    output: { type: "object", properties: {
      filename: { type: "string" }, rows: { type: "integer" }, content_base64: { type: "string" } } },
  },
  "/v1/compliance-check": {
    input: { type: "object", properties: {
      product: { type: "object", properties: {
        name: { type: "string" }, options_count: { type: "integer" },
        has_text_on_thumb: { type: "boolean" }, status: { type: "string" } } },
      products: { type: "array" } } },
    output: { type: "object", properties: {
      checked: { type: "integer" }, results: { type: "array", items: { type: "object", properties: {
        risk_score: { type: "integer" }, risk_level: { type: "string" }, issues: { type: "array" } } } } } },
  },
};

const POLICY = {
  effective_date: "2026-12-14",
  source: "Coupang Developer Center notice: Change in Listing Product Quantity Limit Policy",
  weekly_new_option_limit_default: 1000,
  weekly_note: "Adjusted by last-90-day sales history and conversion rate.",
  cumulative_tiers: [
    { min_gmv_90d_krw: 60000000, min_sales_90d: 1000, limit: 500000 },
    { min_gmv_90d_krw: 20000000, min_sales_90d: 400, limit: 200000 },
    { min_gmv_90d_krw: 10000000, min_sales_90d: 200, limit: 100000 },
    { min_gmv_90d_krw: 5000000, min_sales_90d: 100, limit: 50000 },
    { min_gmv_90d_krw: 0, min_sales_90d: 0, limit: 10000 },
  ],
  counted_statuses: ["판매중", "판매중지", "승인대기", "품절"],
  counting_unit: "option ID (VI); a product with 3 colors x 4 sizes counts as 12",
  grace_period_days: 30,
  deletion_rule:
    "After the 30-day grace period, items with no sales in the last 13 months may be deleted up to the excess quantity, oldest modification date first.",
  review_cycle: "Limits are recalculated in the first week of every month from the last 90 days.",
  thumbnail_rule: {
    effective: "2026-11-19 (enforcement strengthened)",
    rule: "No text, logos, or promotional copy on the representative (thumbnail) image.",
    note: "Verify current WING notice before relying on this date; enforcement details change.",
  },
};

const HEADER_MAP = {
  product_id: ["product_id", "등록상품ID", "업체상품코드", "상품ID", "노출상품ID", "등록 상품 ID"],
  name: ["name", "등록상품명", "상품명", "노출상품명"],
  status: ["status", "판매상태", "상품상태", "승인상태"],
  options_count: ["options_count", "옵션수", "옵션 개수", "등록옵션수", "옵션 수"],
  last_sold_date: ["last_sold_date", "마지막판매일", "최근판매일", "최종판매일"],
  registered_date: ["registered_date", "등록일", "최초등록일", "상품등록일"],
  modified_date: ["modified_date", "최종수정일", "수정일"],
  sales_90d: ["sales_90d", "90일판매수량", "최근90일판매량", "90일 판매수량"],
  revenue_90d: ["revenue_90d", "90일매출", "최근90일매출", "90일 매출"],
  has_text_on_thumb: ["has_text_on_thumb", "대표이미지문구여부", "대표이미지 문구 여부"],
};
const REVERSE = {};
for (const [field, aliases] of Object.entries(HEADER_MAP))
  for (const a of aliases) REVERSE[a.trim().toLowerCase()] = field;

const ZOMBIE = new Set(["품절", "판매중지", "일시품절", "판매 중지", "paused", "out_of_stock", "out of stock"]);
const PROMO_WORDS = ["최저가", "무료배송", "1위", "할인", "특가", "세일", "sale", "best", "인기", "추천", "품절임박", "한정"];
const ACTION = {
  critical: "즉시 삭제 권장 (자동삭제 대상)",
  zombie: "미판매 품절/중지 정리",
  heavy: "미판매 옵션 축소/통합",
  ok: "정상 유지",
};

// ---------- helpers ----------
function num(v, dflt = 0) {
  if (v === null || v === undefined || v === "") return dflt;
  if (typeof v === "number") return v;
  const s = String(v).replace(/,/g, "").replace(/[^0-9.\-]/g, "");
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : dflt;
}
function bool(v) {
  if (typeof v === "boolean") return v;
  return ["true", "1", "y", "yes", "예", "있음", "o"].includes(String(v ?? "").trim().toLowerCase());
}
function parseDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-./]?(\d{1,2})[-./]?(\d{1,2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, mo, d };
}
function iso(d) {
  return d ? `${d.y}-${String(d.mo).padStart(2, "0")}-${String(d.d).padStart(2, "0")}` : null;
}
function cmpDate(a, b) { return a.y - b.y || a.mo - b.mo || a.d - b.d; }
function minusMonths(d, months) {
  let y = d.y, mo = d.mo - months;
  while (mo <= 0) { mo += 12; y -= 1; }
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { y, mo, d: Math.min(d.d, last) };
}
function todayKST() {
  const t = new Date(Date.now() + 9 * 3600 * 1000);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
function round2(x) { return Math.round(x * 100) / 100; }

function normalizeProduct(raw) {
  const p = {};
  for (const [k, v] of Object.entries(raw || {})) {
    const field = REVERSE[String(k).trim().toLowerCase()] || String(k).trim();
    if (!(field in p) || p[field] === null || p[field] === "") p[field] = v;
  }
  const oc = Math.trunc(num(p.options_count, 0));
  return {
    product_id: String(p.product_id ?? "").trim(),
    name: String(p.name ?? "").trim(),
    status: String(p.status ?? "").trim(),
    options_count: oc || null,
    last_sold_date: parseDate(p.last_sold_date),
    registered_date: parseDate(p.registered_date),
    modified_date: parseDate(p.modified_date),
    sales_90d: Math.trunc(num(p.sales_90d, 0)),
    revenue_90d: Math.trunc(num(p.revenue_90d, 0)),
    has_text_on_thumb: bool(p.has_text_on_thumb),
  };
}

// Minimal CSV parser: quotes, escaped quotes, delimiter sniff (comma/tab/semicolon).
function parseCSV(text) {
  const firstLine = text.slice(0, 4096).split(/\r?\n/)[0] || "";
  const delim = ["\t", ";", ","].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = [];
  let row = [], cell = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
      } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  if (!rows.length) return [];
  const headers = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim());
  return rows.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, i) => { o[h] = r[i] ?? ""; });
    return o;
  });
}

function decodeCSVBytes(bytes) {
  // Try UTF-8 (strict); fall back to EUC-KR/CP949 via TextDecoder.
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("euc-kr").decode(bytes);
  }
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}

function extractProducts(payload) {
  let rows;
  if (Array.isArray(payload.products)) rows = payload.products;
  else if (payload.csv_base64) rows = parseCSV(decodeCSVBytes(base64ToBytes(payload.csv_base64)));
  else if (payload.csv_text) rows = parseCSV(String(payload.csv_text));
  else throw new Error("Provide one of: products (array), csv_text, csv_base64");
  let products = rows.filter((r) => r && typeof r === "object").map(normalizeProduct);

  // Option-row exports: no options_count column, one row per option.
  if (products.length && products.every((p) => p.options_count === null)) {
    const grouped = new Map();
    for (const p of products) {
      const key = p.product_id || `row-${grouped.size}`;
      if (grouped.has(key)) {
        const g = grouped.get(key);
        g.options_count += 1;
        g.sales_90d = Math.max(g.sales_90d, p.sales_90d);
        g.has_text_on_thumb = g.has_text_on_thumb || p.has_text_on_thumb;
        if (p.last_sold_date && (!g.last_sold_date || cmpDate(p.last_sold_date, g.last_sold_date) > 0))
          g.last_sold_date = p.last_sold_date;
      } else {
        grouped.set(key, { ...p, options_count: 1 });
      }
    }
    products = [...grouped.values()];
  }
  for (const p of products) if (!p.options_count) p.options_count = 1;
  return products;
}

function tierLimit(payload) {
  if (payload.tier_limit) return Math.trunc(num(payload.tier_limit));
  const gmv = num(payload.gmv_90d_krw ?? payload.revenue_90d_total);
  const sales = num(payload.sales_90d_total);
  for (const tier of POLICY.cumulative_tiers) {
    if (gmv >= tier.min_gmv_90d_krw || sales >= tier.min_sales_90d) {
      if (tier.limit === 10000 && (gmv || sales)) return 10000;
      if (tier.limit !== 10000) return tier.limit;
    }
  }
  return 10000;
}

function classify(p, reference) {
  const cutoff = minusMonths(reference, 13);
  const reasons = [];
  let critical = false;
  if (p.last_sold_date && cmpDate(p.last_sold_date, cutoff) <= 0) {
    critical = true;
    reasons.push(`마지막 판매일 ${iso(p.last_sold_date)} — 13개월 이상 미판매 (자동삭제 대상)`);
  } else if (!p.last_sold_date && p.registered_date && cmpDate(p.registered_date, cutoff) <= 0) {
    critical = true;
    reasons.push(`판매 기록 없음 + 등록일 ${iso(p.registered_date)} — 13개월 경과 (자동삭제 대상)`);
  }
  if (p.has_text_on_thumb) reasons.push("대표이미지 문구/로고 단속 위험");
  if (critical) return ["critical", reasons];
  if (ZOMBIE.has(p.status.trim().toLowerCase()) || ZOMBIE.has(p.status.trim())) {
    reasons.push(`상태 '${p.status}' — 한도에 포함되는 좀비 옵션`);
    return ["zombie", reasons];
  }
  if (p.options_count >= 20 && p.sales_90d === 0) {
    reasons.push(`옵션 ${p.options_count}개 + 최근 90일 판매 0 — 옵션 축소/통합 권장`);
    return ["heavy", reasons];
  }
  return ["ok", reasons];
}

function audit(payload) {
  const reference = parseDate(payload.reference_date) || todayKST();
  const products = extractProducts(payload);
  const limit = tierLimit(payload);
  const counts = { critical: 0, zombie: 0, heavy: 0, ok: 0 };
  const optionsByClass = { critical: 0, zombie: 0, heavy: 0, ok: 0 };
  let totalOptions = 0;
  const items = products.map((p) => {
    const [cls, reasons] = classify(p, reference);
    counts[cls] += 1;
    optionsByClass[cls] += p.options_count;
    totalOptions += p.options_count;
    return {
      product_id: p.product_id, name: p.name, status: p.status,
      options_count: p.options_count,
      last_sold_date: iso(p.last_sold_date),
      sales_90d: p.sales_90d, has_text_on_thumb: p.has_text_on_thumb,
      class: cls, action: ACTION[cls], reasons,
    };
  });
  const order = { critical: 0, zombie: 1, heavy: 2, ok: 3 };
  items.sort((a, b) => order[a.class] - order[b.class] || b.options_count - a.options_count);
  const cleanupOptions = optionsByClass.critical + optionsByClass.zombie;
  const overBy = Math.max(0, totalOptions - limit);
  return {
    reference_date: iso(reference),
    tier_limit: limit,
    weekly_new_option_limit_default: POLICY.weekly_new_option_limit_default,
    total_products: products.length,
    total_options: totalOptions,
    usage_pct: limit ? round2((totalOptions / limit) * 100) : null,
    over_by_options: overBy,
    at_risk: overBy > 0,
    counts,
    options_by_class: optionsByClass,
    cleanup_candidate_options: cleanupOptions,
    projected_options_after_cleanup: totalOptions - cleanupOptions,
    projected_usage_pct_after_cleanup: limit ? round2(((totalOptions - cleanupOptions) / limit) * 100) : null,
    thumbnail_risk_products: items.filter((i) => i.has_text_on_thumb).length,
    items,
    policy_effective_date: POLICY.effective_date,
  };
}

function complianceCheck(payload) {
  const rawItems = payload.products || (payload.product ? [payload.product] : [payload]);
  const results = rawItems.map((raw) => {
    const p = normalizeProduct(raw && typeof raw === "object" ? raw : {});
    let score = 0;
    const issues = [];
    if (p.has_text_on_thumb) {
      score += 50;
      issues.push({ severity: "critical", issue: "대표이미지에 문구/로고 있음", fix: "글자·로고 없는 순백 배경 대표이미지로 교체" });
    }
    const name = p.name;
    if (!name) {
      score += 20;
      issues.push({ severity: "warning", issue: "상품명 없음", fix: "브랜드+상품명+핵심 스펙 순으로 작성" });
    }
    const hits = PROMO_WORDS.filter((w) => name.toLowerCase().includes(w.toLowerCase()));
    if (hits.length) {
      score += Math.min(30, 10 * hits.length);
      issues.push({ severity: "warning", issue: `상품명에 홍보성 표현: ${hits.join(", ")}`, fix: "홍보 문구 제거, 검색 키워드는 속성/태그로 이동" });
    }
    if (name.length > 100) {
      score += 10;
      issues.push({ severity: "info", issue: `상품명 ${name.length}자 — 과도하게 김`, fix: "핵심 키워드 중심으로 100자 이내로 축약" });
    }
    if ((p.options_count || 1) >= 50) {
      score += 15;
      issues.push({ severity: "warning", issue: `옵션 ${p.options_count}개 — 누적 한도 소모 큼`, fix: "미판매 옵션 통합/삭제 검토" });
    }
    if (ZOMBIE.has(p.status.trim())) {
      score += 10;
      issues.push({ severity: "info", issue: `상태 '${p.status}'도 누적 한도에 포함됨`, fix: "재판매 계획 없으면 삭제" });
    }
    score = Math.min(score, 100);
    const level = score >= 50 ? "high" : score >= 20 ? "medium" : "low";
    return { product_id: p.product_id, name, risk_score: score, risk_level: level, issues };
  });
  return { checked: results.length, results, policy_effective_date: POLICY.effective_date };
}

function cleanupRows(payload) {
  const classes = payload.classes || ["critical", "zombie"];
  const items = Array.isArray(payload.items) ? payload.items : audit(payload).items;
  return items.filter((i) => classes.includes(i.class));
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function rowsToCSV(rows) {
  const lines = [["등록상품ID", "등록상품명", "판매상태", "옵션수", "마지막판매일", "분류", "조치", "사유"].join(",")];
  for (const r of rows)
    lines.push([r.product_id, r.name, r.status, r.options_count, r.last_sold_date || "", r.class, r.action, (r.reasons || []).join("; ")]
      .map(csvEscape).join(","));
  // UTF-8 BOM so Excel/WING opens Korean correctly
  return new TextEncoder().encode("\uFEFF" + lines.join("\r\n") + "\r\n");
}


// ---------- OpenAPI (x402scan discovery) ----------
function paymentInfo(path, env) {
  return {
    price: { mode: "fixed", currency: "USD", amount: (PRICES[path] / 1e6).toFixed(6) },
    protocols: [{ x402: { scheme: "exact", network: network(env), payTo: env.PAY_TO_ADDRESS || "", asset: USDC_BASE } }],
  };
}
function openApiDoc(env, base) {
  const ops = {
    "/v1/audit": ["audit_coupang_catalog", { tier_limit: 10000, reference_date: "2026-12-17", products: [{ product_id: "123", name: "Example", status: "판매중", options_count: 12, last_sold_date: "2025-01-01", sales_90d: 0, has_text_on_thumb: false }] }],
    "/v1/cleanup-export": ["generate_wing_cleanup_file", { classes: ["critical", "zombie"], products: [{ product_id: "123", name: "Example", status: "품절", options_count: 12, last_sold_date: "2025-01-01" }] }],
    "/v1/compliance-check": ["check_listing_compliance", { product: { name: "Example", options_count: 12, has_text_on_thumb: false, status: "판매중" } }],
  };
  const paths = {};
  for (const [path, [operationId, example]] of Object.entries(ops)) {
    paths[path] = { post: {
      operationId, summary: DESCRIPTIONS[path], tags: ["Coupang Seller Guard"],
      "x-payment-info": paymentInfo(path, env),
      requestBody: { required: true, content: { "application/json": { schema: SCHEMAS[path].input, example } } },
      responses: {
        "200": { description: "OK", content: { "application/json": { schema: SCHEMAS[path].output } } },
        "400": { description: "Bad Request" },
        "402": { description: "Payment Required" },
      },
    } };
  }
  for (const [path, summary] of [
    ["/v1/policy", "Free. Coupang listing-quantity limit policy rules (effective 2026-12-14)."],
    ["/health", "Free. Health check."],
    ["/.well-known/x402", "Free. x402 discovery document."],
    ["/.well-known/agent-card.json", "Free. Agent card."],
    ["/llms.txt", "Free. LLM-readable service summary."],
    ["/openapi.json", "Free. This OpenAPI document."],
  ]) paths[path] = { get: { operationId: "get_" + path.replace(/[^a-z0-9]+/gi, "_"), summary,
    "x-free": true,
    responses: { "200": { description: "OK" } } } };
  return {
    openapi: "3.1.0",
    info: { title: "Coupang Seller Guard", version: "1.0.0",
      description: "Coupang (Korea) seller catalog audit against the 2026-12-14 listing-quantity limit policy. Paid per call via x402 (USDC on Base).",
      "x-guidance": "Start with GET /v1/policy (free) for the policy rules. Paid tools: POST /v1/audit ($0.02; products array or WING csv_base64/csv_text, CP949 or UTF-8), POST /v1/cleanup-export ($0.01; audit items or products + classes), POST /v1/compliance-check ($0.01; product or products). Unpaid requests return HTTP 402 with x402 accepts; pay USDC on Base and retry with the X-PAYMENT header. An Idempotency-Key header makes retries safe. MCP is also available at POST /mcp." },
    servers: [{ url: base }],
    ...(env.PAY_TO_ADDRESS ? { "x-discovery": { ownershipProofs: [env.PAY_TO_ADDRESS] } } : {}),
    paths,
  };
}

// ---------- x402 gate ----------
function isSandbox(env) { return String(env.X402_SANDBOX ?? "false").toLowerCase() === "true"; }
function network(env) { const n=String(env.X402_NETWORK||"base").toLowerCase(); return n==="base-mainnet"||n==="eip155:8453" ? "base" : n; }
function configError(env) {
  // Production (default): fail fast/closed when required config is missing.
  if (String(env.X402_ENABLED ?? "true").toLowerCase() === "false" || isSandbox(env)) return null;
  const missing = [];
  if (!env.PAY_TO_ADDRESS) missing.push("PAY_TO_ADDRESS");
  if (!env.FACILITATOR_URL) missing.push("FACILITATOR_URL");
  return missing.length
    ? `server misconfigured: missing ${missing.join(", ")} (set them, or X402_SANDBOX=true for local testing)`
    : null;
}
function accepts(path, env, base) {
  return [{
    scheme: "exact",
    network: network(env),
    maxAmountRequired: String(PRICES[path]),
    resource: base ? `${base}${path}` : path,
    description: DESCRIPTIONS[path],
    mimeType: "application/json",
    payTo: env.PAY_TO_ADDRESS || "",
    maxTimeoutSeconds: 60,
    asset: USDC_BASE,
    extra: { name: "USD Coin", version: "2" },
    outputSchema: {
      input: { type: "http", method: "POST", bodyType: "json", bodyFields: SCHEMAS[path]?.input?.properties || {} },
      output: SCHEMAS[path]?.output || { type: "object" },
    },
  }];
}
function paymentRequired(path, env, base, why, detail) {
  return json(402, {
    x402Version: 1, error: why, ...(detail ? { facilitatorDetail: detail } : {}), accepts: accepts(path, env, base),
    discovery: { description: DESCRIPTIONS[path], input_schema: SCHEMAS[path]?.input, output_schema: SCHEMAS[path]?.output },
  });
}

function x402Enabled(env) { return String(env.X402_ENABLED ?? "true").toLowerCase() !== "false"; }
function hasPaymentHeader(request) {
  return !!(request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT"));
}
// Input validation for paid endpoints, run after the unpaid-probe 402
// check but before payment verify/settle so invalid paid requests get
// 400 and are never charged.
function validatePaidInput(path, payload) {
  if (!payload || typeof payload !== "object") throw new Error("JSON object body required");
  if (path === "/v1/audit") extractProducts(payload);
  else if (path === "/v1/cleanup-export" && !Array.isArray(payload.items)) extractProducts(payload);
  // compliance-check accepts product / products / a bare product object.
}
// Verify only; settlement is deferred until input validation and the tool
// run have succeeded, so invalid requests are never charged.
// Returns [ok, reason, httpStatusIfNotOk, detail, settle] where settle is
// an async () => [ok, reason, httpStatusIfNotOk, detail]. Fail-closed: any
// facilitator problem (non-2xx, invalid, settle failure, network error)
// blocks the call.
async function paymentVerify(request, path, env, base) {
  const noopSettle = async () => [true, "no-settle", 200, null];
  if (!x402Enabled(env)) return [true, "disabled", 200, null, noopSettle];
  const cfg = configError(env);
  if (cfg) return [false, cfg, 500, null, null];
  const header = request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT") || "";
  if (!header) return [false, "payment required", 402, null, null];
  if (isSandbox(env)) return [header.trim() === "test-paid", "sandbox", 402, null, noopSettle];
  const facilitator = String(env.FACILITATOR_URL).replace(/\/$/, "");
  let payload; try { payload = JSON.parse(atob(header)); } catch { return [false, "invalid X-PAYMENT header", 402, { stage: "decode" }, null]; }
  if (payload.network === "base-mainnet") payload.network = "base";
  const body = JSON.stringify({ x402Version: 1, paymentPayload: payload, paymentRequirements: accepts(path, env, base)[0] });
  try {
    const vResp = await fetch(`${facilitator}/verify`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    const vText = await vResp.text(); const vData = (()=>{try{return JSON.parse(vText)}catch{return null}})();
    if (!vResp.ok || !vData || vData.isValid !== true)
      return [false, `facilitator rejected payment: ${vData?.invalidReason || `verify HTTP ${vResp.status}`}`, 402, { stage: "verify", status: vResp.status, body: vData ?? vText }, null];
  } catch (e) {
    return [false, `facilitator error: ${e.message}`, 502, null, null];
  }
  const settle = async () => {
    try {
      const sResp = await fetch(`${facilitator}/settle`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      });
      const sText = await sResp.text(); const sData = (()=>{try{return JSON.parse(sText)}catch{return null}})();
      if (!sResp.ok || !sData || sData.success !== true)
        return [false, `payment settlement failed: ${sData?.errorReason || sData?.error || `settle HTTP ${sResp.status}`}`, 402, { stage: "settle", status: sResp.status, body: sData ?? sText }];
      return [true, "facilitator", 200, null];
    } catch (e) {
      return [false, `facilitator error: ${e.message}`, 502, null];
    }
  };
  return [true, "facilitator", 200, null, settle];
}

function llmsTxt(base) { return `# Coupang Seller Guard Agent API

Diagnoses Coupang (Korea) seller catalogs against the 2026-12-14 listing
quantity limit policy: cumulative option limits (10,000-500,000 by tier),
weekly 1,000 new options, 13-month unsold auto-deletion, zombie
(paused/out-of-stock) options counting toward the limit, and the
representative-image text/logo enforcement.

## Endpoints
- GET ${base}/v1/policy — free. Policy rules JSON.
- POST ${base}/v1/audit — $0.02 USDC via x402 (Base). Body: {"tier_limit":10000,
  "reference_date":"2026-12-17","products":[{product_id,name,status,
  options_count,last_sold_date,sales_90d,has_text_on_thumb}]} or
  {"csv_base64":"..."} (CP949 or UTF-8 WING export). Returns usage %,
  per-class counts (critical/zombie/heavy/ok) and sorted items with actions.
- POST ${base}/v1/cleanup-export — $0.01. Body: audit items or products +
  {"classes":["critical","zombie"]}. Returns base64 UTF-8 BOM CSV
  for WING bulk cleanup (add ?download=1 for the raw file).
- POST ${base}/v1/compliance-check — $0.01. Body: {"product":{name,
  options_count,has_text_on_thumb,status}}. Returns risk score 0-100,
  issues and fixes.

## Payment
x402 exact scheme, USDC on Base (eip155:8453). Unpaid requests return
HTTP 402 with an \`accepts\` array. Discovery: ${base}/.well-known/x402
`; }

// ---------- MCP (JSON-RPC over HTTP) ----------
const MCP_TOOLS = [
  { name: "get_coupang_policy_rules", path: null, price: "Free",
    description: "Get Coupang listing-quantity limit policy rules (effective 2026-12-14): cumulative option tiers, weekly new-option limit, 13-month unsold auto-deletion, zombie options. Free.",
    inputSchema: { type: "object", properties: {} } },
  { name: "audit_coupang_catalog", path: "/v1/audit", price: "$0.02",
    description: "Audit a Coupang seller catalog against the listing-quantity limit policy: option-limit usage %, critical/zombie/heavy/ok classification with actions. Accepts products array or WING csv_base64/csv_text (CP949 or UTF-8). Price: $0.02 via x402 (USDC on Base).",
    inputSchema: null },
  { name: "generate_wing_cleanup_file", path: "/v1/cleanup-export", price: "$0.01",
    description: "Generate a WING bulk cleanup CSV (base64, UTF-8 BOM) from audit items or products, filtered by classes (default critical+zombie). Price: $0.01 via x402 (USDC on Base).",
    inputSchema: null },
  { name: "check_listing_compliance", path: "/v1/compliance-check", price: "$0.01",
    description: "Check Coupang listing compliance risk (product name, options, representative-image text/logo rule) and return a 0-100 risk score with issues and fixes. Price: $0.01 via x402 (USDC on Base).",
    inputSchema: null },
];
for (const t of MCP_TOOLS) if (!t.inputSchema) t.inputSchema = SCHEMAS[t.path]?.input || { type: "object", properties: {} };
function runMcpTool(name, args) {
  if (name === "get_coupang_policy_rules") return POLICY;
  if (name === "audit_coupang_catalog") return audit(args || {});
  if (name === "check_listing_compliance") return complianceCheck(args || {});
  if (name === "generate_wing_cleanup_file") {
    const rows = cleanupRows(args || {});
    return { filename: "wing_cleanup.csv", content_type: "text/csv; charset=utf-8",
      rows: rows.length, content_base64: bytesToBase64(rowsToCSV(rows)) };
  }
  throw new Error(`unknown tool: ${name}`);
}
async function handleMcp(request, env, base) {
  let rpc;
  try { rpc = await request.json(); } catch { return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
  const { id = null, method, params = {} } = rpc;
  const reply = (result) => json(200, { jsonrpc: "2.0", id, result });
  const fail = (code, message) => json(200, { jsonrpc: "2.0", id, error: { code, message } });
  if (method === "initialize")
    return reply({ protocolVersion: params.protocolVersion || "2024-11-05", capabilities: { tools: {} },
      serverInfo: { name: "coupang-seller-guard", version: "1.0.0" } });
  if (method === "notifications/initialized") return new Response(null, { status: 202, headers: CORS_HEADERS });
  if (method === "ping") return reply({});
  if (method === "tools/list")
    return reply({ tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
  if (method === "tools/call") {
    const tool = MCP_TOOLS.find((t) => t.name === params.name);
    if (!tool) return fail(-32602, `unknown tool: ${params.name}`);
    let idemKey = null, settle = null;
    if (tool.path) {
      try { idemKey = idempotencyKey(request, `/mcp:${params.name}`); }
      catch (e) { return json(400, { jsonrpc: "2.0", id, error: { code: -32602, message: e.message } }); }
      const cached = idempotencyGet(idemKey);
      if (cached) return cached;
      // Unpaid probe (incl. empty/invalid arguments) gets the 402
      // challenge before any input validation.
      if (x402Enabled(env) && !hasPaymentHeader(request))
        return paymentRequired(tool.path, env, base, "payment required");
      try { validatePaidInput(tool.path, params.arguments || {}); }
      catch (e) { return json(400, { jsonrpc: "2.0", id, error: { code: -32602, message: e.message } }); }
      const [ok, why, status, detail, settleFn] = await paymentVerify(request, tool.path, env, base);
      if (!ok) return status === 402 ? paymentRequired(tool.path, env, base, why, detail) : json(status, { error: why, ...(detail ? { facilitatorDetail: detail } : {}) });
      settle = settleFn;
    }
    try {
      const data = runMcpTool(params.name, params.arguments || {});
      if (settle) {
        const [sOk, sWhy, sStatus, sDetail] = await settle();
        if (!sOk) return sStatus === 402 ? paymentRequired(tool.path, env, base, sWhy, sDetail) : json(sStatus, { error: sWhy, ...(sDetail ? { facilitatorDetail: sDetail } : {}) });
      }
      return await idempotencyStore(idemKey,
        reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }));
    } catch (e) {
      return reply({ content: [{ type: "text", text: `Error: ${e.message}` }], isError: true });
    }
  }
  return fail(-32601, `method not found: ${method}`);
}


const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-PAYMENT,PAYMENT-SIGNATURE,Idempotency-Key",
  "Access-Control-Expose-Headers": "X-PAYMENT-RESPONSE,X-Idempotent-Replay",
};

// ---------- idempotency (in-memory, per isolate) ----------
// Same Idempotency-Key + path within TTL returns the cached paid success
// response instead of settling payment again. Only 200 responses that went
// through the payment gate are stored.
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const idempotencyCache = new Map(); // key -> {expires, status, contentType, disposition, body(ArrayBuffer)}
function idempotencyKey(request, scope) {
  const raw = (request.headers.get("Idempotency-Key") || "").trim();
  if (!raw) return null;
  if (raw.length > 255) throw new Error("Idempotency-Key too long (max 255 chars)");
  return `${scope}\n${raw}`;
}
function idempotencyGet(key) {
  if (!key) return null;
  const hit = idempotencyCache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) { idempotencyCache.delete(key); return null; }
  return new Response(hit.body, {
    status: hit.status,
    headers: { "Content-Type": hit.contentType, "X-Idempotent-Replay": "true",
      ...(hit.disposition ? { "Content-Disposition": hit.disposition } : {}), ...CORS_HEADERS },
  });
}
async function idempotencyStore(key, response) {
  if (!key || response.status !== 200) return response;
  const body = await response.clone().arrayBuffer();
  if (idempotencyCache.size >= 1000) {
    const now = Date.now();
    for (const [k, v] of idempotencyCache) if (v.expires <= now) idempotencyCache.delete(k);
    while (idempotencyCache.size >= 1000) idempotencyCache.delete(idempotencyCache.keys().next().value);
  }
  idempotencyCache.set(key, {
    expires: Date.now() + IDEMPOTENCY_TTL_MS, status: response.status,
    contentType: response.headers.get("Content-Type") || "application/json; charset=utf-8",
    disposition: response.headers.get("Content-Disposition"), body,
  });
  return response;
}

function json(code, obj) {
  return new Response(JSON.stringify(obj), {
    status: code, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const base = String(env.PUBLIC_BASE_URL || url.origin).replace(/\/$/, "");

    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: CORS_HEADERS });

    if (request.method === "GET") {
      if (path === "/" || path === "/health")
        return json(200, { service: "coupang-seller-guard", ok: true, policy_effective_date: POLICY.effective_date });
      if (path === "/policy")
        return new Response(null, { status: 301, headers: { Location: `${base}/v1/policy`, ...CORS_HEADERS } });
      if (path === "/v1/policy") return json(200, POLICY);
      if (path === "/openapi.json") return json(200, openApiDoc(env, base));
      if (path === "/.well-known/x402")
        return json(200, {
          version: 1, x402Version: 1,
          resources: Object.keys(PRICES).map((p) => `${base}${p}`),
          ...(env.PAY_TO_ADDRESS ? { ownershipProofs: [env.PAY_TO_ADDRESS] } : {}),
        });
      if (path === "/.well-known/agent-card.json")
        return json(200, {
          name: "Coupang Seller Guard",
          description: "Coupang catalog audit API: option limits, 13-month unsold deletion risk, zombie options, thumbnail compliance.",
          url: base,
          version: "1.0.0",
          capabilities: [...Object.keys(DESCRIPTIONS), "/v1/policy"],
          endpoints: { policy: `${base}/v1/policy`, audit: `${base}/v1/audit`,
            cleanup_export: `${base}/v1/cleanup-export`, compliance_check: `${base}/v1/compliance-check`, mcp: `${base}/mcp` },
          payment: { protocol: "x402", network: network(env), asset: "USDC", payTo: env.PAY_TO_ADDRESS || "" },
        });
      if (path === "/llms.txt")
        return new Response(llmsTxt(base), { headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS } });
      return json(404, { error: "not found", path });
    }

    if (request.method === "POST") {
      if (path === "/mcp") return handleMcp(request, env, base);
      if (!(path in PRICES)) return json(404, { error: "not found", path });
      let idemKey;
      try { idemKey = idempotencyKey(request, path); }
      catch (e) { return json(400, { error: e.message }); }
      const cached = idempotencyGet(idemKey);
      if (cached) return cached;
      // Unpaid probe (empty/invalid body included) gets the 402 challenge
      // before body parsing or input validation.
      if (x402Enabled(env) && !hasPaymentHeader(request))
        return paymentRequired(path, env, base, "payment required");

      const raw = new Uint8Array(await request.arrayBuffer());
      let payload;
      try {
        const text = new TextDecoder("utf-8").decode(raw);
        payload = text.trim() ? JSON.parse(text) : {};
      } catch {
        payload = { csv_text: decodeCSVBytes(raw) }; // raw CSV body support for /v1/audit
      }
      try { validatePaidInput(path, payload); }
      catch (e) { return json(400, { error: e.message }); }
      const [ok, why, status, detail, settle] = await paymentVerify(request, path, env, base);
      if (!ok) return status === 402 ? paymentRequired(path, env, base, why, detail) : json(status, { error: why, ...(detail ? { facilitatorDetail: detail } : {}) });
      let response;
      try {
        if (path === "/v1/audit") response = json(200, audit(payload));
        else if (path === "/v1/compliance-check") response = json(200, complianceCheck(payload));
        else {
          // cleanup-export (CSV only in Worker build)
          const rows = cleanupRows(payload);
          const data = rowsToCSV(rows);
          response = url.searchParams.get("download") === "1"
            ? new Response(data, {
                headers: {
                  "Content-Type": "text/csv; charset=utf-8",
                  "Content-Disposition": 'attachment; filename="wing_cleanup.csv"',
                  ...CORS_HEADERS,
                },
              })
            : json(200, {
                filename: "wing_cleanup.csv",
                content_type: "text/csv; charset=utf-8",
                rows: rows.length,
                content_base64: bytesToBase64(data),
              });
        }
      } catch (e) {
        return json(400, { error: e.message });
      }
      const [sOk, sWhy, sStatus, sDetail] = await settle();
      if (!sOk) return sStatus === 402 ? paymentRequired(path, env, base, sWhy, sDetail) : json(sStatus, { error: sWhy, ...(sDetail ? { facilitatorDetail: sDetail } : {}) });
      return await idempotencyStore(idemKey, response);
    }

    return json(405, { error: "method not allowed" });
  },
};
