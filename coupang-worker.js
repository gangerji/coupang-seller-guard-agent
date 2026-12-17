// Coupang Seller Guard — Cloudflare Worker (single file, no dependencies)
// Deploy: Cloudflare dashboard → Workers & Pages → Create → paste this file → Deploy.
// Env vars (Settings → Variables): PAY_TO_ADDRESS (Base wallet for USDC, required),
//   FACILITATOR_URL (required in production), X402_NETWORK (default base-mainnet),
//   PUBLIC_BASE_URL (absolute HTTPS base for discovery docs),
//   X402_SANDBOX="true" (dev only; default false = real payments, fail-closed).
// Policy verified 2026-12-17 against Coupang Developer Center notice
// "Change in Listing Product Quantity Limit Policy" (effective 2026-12-14).

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PRICES = { "/v1/audit": 20000, "/v1/cleanup-export": 10000, "/v1/compliance-check": 10000, "/v1/preflight-check": 20000 }; // USDC atomic (6dp)
const DESCRIPTIONS = {
  "/v1/audit": "Coupang catalog audit: option-limit usage, 13-month unsold, zombie options ($0.02)",
  "/v1/cleanup-export": "WING cleanup file generation, CSV ($0.01)",
  "/v1/compliance-check": "Listing compliance risk check incl. thumbnail text rule ($0.01)",
  "/v1/preflight-check": "Pre-registration listing preflight: brand/GTIN/model, category certifications, name/keyword limits, forbidden & efficacy claims, trademark, purchase options ($0.02)",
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
  "/v1/preflight-check": {
    input: { type: "object", properties: {
      name: { type: "string", description: "Product name (alias: product_name), max 100 chars" },
      product_name: { type: "string" },
      category: { type: "string", example: "가전디지털>계절가전>선풍기" },
      brand: { type: "string" },
      gtin: { type: "string", description: "Barcode GTIN-8/12/13/14 (alias: barcode)" },
      barcode: { type: "string" },
      model_number: { type: "string", description: "Model number (alias: model)" },
      model: { type: "string" },
      search_keywords: { type: "array", items: { type: "string" }, description: "Max 20 (alias: search_terms; comma-separated string also accepted)" },
      search_terms: { type: "array", items: { type: "string" } },
      options: { type: "array", description: "Purchase options", items: { type: "object", properties: {
        name: { type: "string" }, values: { type: "array", items: { type: "string" } },
        required: { type: "boolean" } } } },
      certifications: { type: "array", description: "Held certifications, e.g. [{type:'KC',number:'...'}] or ['kc']",
        items: { type: "object", properties: { type: { type: "string" }, number: { type: "string" } } } },
      is_parallel_import: { type: "boolean" },
      import_type: { type: "string", example: "parallel" },
      description: { type: "string", description: "Optional detail text, scanned for forbidden/efficacy claims" },
      product: { type: "object", description: "Single product object (alternative to bare fields)" },
      products: { type: "array", description: "Batch of product objects; returns {checked, results}" } } },
    output: { type: "object", properties: {
      decision: { type: "string", enum: ["pass", "warn", "fail"] },
      readiness_score: { type: "integer" },
      product_name: { type: "string" }, category: { type: "string" },
      checks: { type: "array", items: { type: "object", properties: {
        id: { type: "string" }, label: { type: "string" },
        status: { type: "string", enum: ["pass", "warn", "fail"] },
        detail: { type: "string" }, fix: { type: ["string", "null"] } } } },
      summary: { type: "object" }, fixes: { type: "array", items: { type: "string" } },
      next_action: { type: "string" } } },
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


// ---------- preflight-check (등록 전 사전검수 팩) ----------
// Deterministic pre-registration checks for a single Coupang listing:
// brand/GTIN/model presence, category certification checklist, name and
// search-keyword limits, forbidden/exaggerated expressions, suspected
// third-party trademark use, and required purchase options.
// Data lists drafted by the DeepSeek worker, reviewed and trimmed here
// (e.g. dropped food keyword "차" which false-positives on 유모차, and
// "마스크" which collides with cosmetics 마스크팩).
const FORBIDDEN_PATTERNS = [
  { label: "플랫폼명 무단 표기(쿠팡)", pattern: /쿠\s*팡|coupang/i },
  { label: "로켓배송 표기", pattern: /로켓\s*배송|로켓\s*프레시|로켓\s*설치|로켓\s*와우|로켓\s*직구/i },
  { label: "전화번호", pattern: /(?<!\d)(?:0(?:10|11|16|17|18|19|2|[3-6]\d|70)[-\s.]?\d{3,4}[-\s.]?\d{4}|1[5-8]\d{2}[-\s.]?\d{4})(?!\d)/ },
  { label: "URL/도메인", pattern: /(?:https?:\/\/|www\.)[^\s]+|[\w-]+\.(?:com|co\.kr|net|kr|shop|store|xyz|io|me)(?:\/[^\s]*)?/i },
  { label: "카카오톡/카톡/오픈채팅 유도", pattern: /카\s*카\s*오\s*톡|카톡|오픈\s*채팅|kakaotalk/i },
  { label: "현금결제/계좌이체/직거래 유도", pattern: /현금\s*결제|계좌\s*이체|무통장\s*입금|직거래|현금\s*거래|계좌\s*입금/i },
  { label: "이메일 주소", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
];
const CLAIM_WORDS = [
  "치료", "완치", "항암", "특효", "만병통치", "아토피", "탈모", "여드름",
  "다이어트 효과", "살빠지는", "살 빠지는", "키크는", "키 크는", "키 성장",
  "부작용 없음", "부작용없음", "의사 추천", "병원 추천", "약사 추천",
  "100% 효과", "확실한 효과", "혈당 조절", "지방 연소", "체중 감량",
  "질병 예방", "통증 완화", "염증 제거", "피부 재생", "주름 제거",
  "기미 제거", "발모", "면역력 증강", "면역 강화", "노화 방지",
  "디톡스", "즉효", "시력 회복", "청력 개선",
];
const KNOWN_BRANDS = [
  "나이키", "아디다스", "뉴발란스", "언더아머", "푸마", "아식스", "컨버스", "반스", "크록스",
  "샤넬", "구찌", "루이비통", "에르메스", "프라다", "버버리", "디올", "코치",
  "애플", "삼성", "LG전자", "다이슨", "소니", "캐논", "샤오미", "필립스",
  "닌텐도", "레고", "디즈니", "마블", "포켓몬", "스타벅스", "이케아", "무신사",
  "노스페이스", "파타고니아", "무인양품", "자라", "유니클로",
  "Nike", "Adidas", "Chanel", "Gucci", "LEGO", "Disney", "JBL",
];
const CERT_RULES = [
  { keywords: ["전기", "전자", "가전", "충전", "배터리", "조명", "선풍기", "히터", "어댑터", "케이블", "멀티탭", "전동", "led"],
    cert: "kc", label: "KC 인증",
    fix: "KC 안전인증/전자파적합등록을 취득하고 인증번호를 상품정보에 등록" },
  { keywords: ["어린이", "유아", "아동", "완구", "장난감", "키즈", "유모차", "카시트", "젖병"],
    cert: "children_kc", label: "어린이제품 안전확인(KC)",
    fix: "어린이제품 안전 특별법에 따라 안전확인 신고/공급자적합성확인을 마치고 KC 마크 표시" },
  { keywords: ["식품", "음료", "간식", "과자", "소스", "김치", "라면", "커피"],
    cert: "food", label: "식품 관련 신고/등록",
    fix: "식품제조가공업 등록/품목제조보고 또는 수입식품 신고를 완료하고 보고번호 등록" },
  { keywords: ["건강기능식품", "영양제", "비타민", "유산균", "프로바이오틱스", "오메가3", "콜라겐", "홍삼", "루테인"],
    cert: "health_food", label: "건강기능식품 신고",
    fix: "건강기능식품 품목제조신고/기능성 원료 인정을 확인하고 신고번호 등록" },
  { keywords: ["화장품", "스킨케어", "메이크업", "선크림", "샴푸", "로션", "세럼", "토너", "클렌저", "마스크팩", "립스틱", "파운데이션"],
    cert: "cosmetics", label: "화장품 책임판매업/기능성 심사",
    fix: "화장품책임판매업 등록 여부를 확인하고, 기능성 화장품이면 식약처 심사 결과 등록" },
  { keywords: ["의료기기", "체온계", "혈압계", "혈당계", "안마", "청진기", "임신테스트기"],
    cert: "medical_device", label: "의료기기 허가·신고",
    fix: "식약처 의료기기 품목허가/신고를 받고 허가번호 등록" },
  { keywords: ["의약외품", "보건용마스크", "kf94", "kf80", "손소독제", "소독제", "치약", "방충제"],
    cert: "quasi_drug", label: "의약외품 허가",
    fix: "식약처 의약외품 품목허가를 받고 허가번호 등록" },
  { keywords: ["병행수입", "해외직구"],
    cert: "import_declaration", label: "수입신고필증",
    fix: "관세청 수입신고필증을 발급받아 등록 (병행수입 증명)" },
];
const CERT_ALIASES = {
  "kc": "kc", "kc인증": "kc", "kc마크": "kc", "전기용품안전인증": "kc",
  "안전인증": "kc", "전자파적합등록": "kc", "전자파인증": "kc",
  "children_kc": "children_kc", "어린이kc": "children_kc", "어린이제품kc": "children_kc",
  "어린이제품안전인증": "children_kc", "어린이제품안전확인": "children_kc", "어린이제품": "children_kc",
  "food": "food", "식품": "food", "식품위생": "food", "식품제조가공업": "food", "수입식품신고": "food",
  "health_food": "health_food", "건강기능식품": "health_food", "건기식": "health_food",
  "cosmetics": "cosmetics", "화장품": "cosmetics", "화장품책임판매업": "cosmetics", "기능성화장품": "cosmetics",
  "medical_device": "medical_device", "의료기기": "medical_device", "의료기기허가": "medical_device",
  "quasi_drug": "quasi_drug", "의약외품": "quasi_drug", "의약외품허가": "quasi_drug",
  "import_declaration": "import_declaration", "수입신고": "import_declaration",
  "수입신고필증": "import_declaration", "수입통관": "import_declaration",
};

function pfStr(v) { return String(v ?? "").trim(); }
function pfNorm(v) { return pfStr(v).replace(/\s+/g, "").toLowerCase(); }
function pfCheck(id, label, status, detail, fix) {
  return { id, label, status, detail, fix: status === "pass" ? null : (fix || null) };
}
function gtinValid(raw) {
  const digits = pfStr(raw).replace(/[\s-]/g, "");
  if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) return false;
  let sum = 0;
  for (let i = digits.length - 2, pos = 0; i >= 0; i--, pos++)
    sum += Number(digits[i]) * (pos % 2 === 0 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}
function pfKeywords(raw) {
  if (Array.isArray(raw)) return raw.map(pfStr).filter(Boolean);
  if (typeof raw === "string") return raw.split(/[,;\n\r]+/).map(pfStr).filter(Boolean);
  return [];
}
function pfOptions(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.purchase_options)) return raw.purchase_options;
  return [];
}
function pfHeldCerts(raw) {
  const held = new Set();
  const add = (v) => {
    const code = CERT_ALIASES[pfNorm(v)];
    if (code) held.add(code);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") add(item);
      else if (item && typeof item === "object") add(item.type || item.name || "");
    }
  } else if (raw && typeof raw === "object") {
    for (const k of Object.keys(raw)) if (raw[k]) add(k);
  }
  if (held.has("children_kc")) held.add("kc"); // 어린이 KC도 KC의 일종
  return held;
}
function pfRequiredCerts(category, isParallel) {
  const cat = category.toLowerCase();
  const reqs = CERT_RULES.filter((r) => r.keywords.some((k) => cat.includes(k)));
  // 건강기능식품은 식품 신고로 갈음하지 않음: 건기식 요건이 있으면 식품 요건은 제외
  const filtered = reqs.some((r) => r.cert === "health_food")
    ? reqs.filter((r) => r.cert !== "food") : reqs;
  if (isParallel && !filtered.some((r) => r.cert === "import_declaration"))
    filtered.push(CERT_RULES.find((r) => r.cert === "import_declaration"));
  return filtered;
}

function preflightOne(p) {
  const name = pfStr(p.name ?? p.product_name);
  const category = pfStr(p.category);
  const brand = pfStr(p.brand);
  const gtin = pfStr(p.gtin ?? p.barcode);
  const model = pfStr(p.model_number ?? p.model);
  const keywords = pfKeywords(p.search_keywords ?? p.search_terms);
  const options = pfOptions(p.options);
  const held = pfHeldCerts(p.certifications);
  const isParallel = p.is_parallel_import === true ||
    /parallel|병행/.test(pfStr(p.import_type).toLowerCase());
  const scanText = [name, keywords.join(" "), pfStr(p.description)].join("\n");
  const checks = [];

  checks.push(brand
    ? pfCheck("brand", "브랜드", "pass", `브랜드 '${brand}' 입력됨`)
    : pfCheck("brand", "브랜드", "warn", "브랜드 누락 — 노출 제한/등록 반려 가능",
        "브랜드를 입력하거나 브랜드 없음 상품이면 그 사유를 확인"));

  if (!gtin && !model) {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "fail",
      "GTIN(바코드)과 모델번호가 모두 없음 — 등록 실패/노출 제한 가능",
      "GTIN 또는 모델번호 중 최소 하나 입력"));
  } else if (gtin && !gtinValid(gtin)) {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "fail",
      `GTIN '${gtin}' 형식/체크디지트 오류 (8/12/13/14자리 숫자)`,
      "바코드 숫자와 체크디지트 재확인"));
  } else if (!gtin || !model) {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "warn",
      `${!gtin ? "GTIN" : "모델번호"} 누락 — 둘 다 있으면 카탈로그 매칭에 유리`,
      "GTIN과 모델번호 모두 입력 권장"));
  } else {
    checks.push(pfCheck("gtin_model", "GTIN/모델번호", "pass", "GTIN 형식 정상, 모델번호 입력됨"));
  }

  checks.push(category
    ? pfCheck("category", "카테고리", "pass", `카테고리 '${category}'`)
    : pfCheck("category", "카테고리", "fail", "카테고리 누락 — 등록 불가",
        "상품에 맞는 카테고리 지정"));

  const required = pfRequiredCerts(category, isParallel);
  const missing = required.filter((r) => !held.has(r.cert));
  if (missing.length) {
    checks.push(pfCheck("certifications", "카테고리 필수 인증", "fail",
      `필수 인증 누락: ${missing.map((r) => r.label).join(", ")}`,
      missing.map((r) => `${r.label}: ${r.fix}`).join("; ")));
  } else if (!required.length) {
    checks.push(pfCheck("certifications", "카테고리 필수 인증", "warn",
      "카테고리 키워드로 필수 인증을 특정하지 못함 — 카테고리별 인증 요건 별도 확인 필요",
      "WING 카테고리별 필수 서류/인증 요건 확인 후 certifications에 입력"));
  } else {
    checks.push(pfCheck("certifications", "카테고리 필수 인증", "pass",
      `필수 인증 보유 확인: ${required.map((r) => r.label).join(", ")}`));
  }

  if (!name) {
    checks.push(pfCheck("product_name_length", "상품명 길이", "fail", "상품명 없음",
      "브랜드+상품명+핵심 스펙 순으로 작성"));
  } else if (name.length > 100) {
    checks.push(pfCheck("product_name_length", "상품명 길이", "fail",
      `상품명 ${name.length}자 — 100자 제한 초과`, "핵심 키워드 중심으로 100자 이내로 축약"));
  } else {
    checks.push(pfCheck("product_name_length", "상품명 길이", "pass", `상품명 ${name.length}자 (100자 이내)`));
  }

  const promoHits = PROMO_WORDS.filter((w) => name.toLowerCase().includes(w.toLowerCase()));
  checks.push(promoHits.length
    ? pfCheck("promo_words", "상품명 홍보 표현", "warn",
        `상품명에 홍보성 표현: ${promoHits.join(", ")}`,
        "홍보 문구 제거, 검색 키워드는 검색어/속성으로 이동")
    : pfCheck("promo_words", "상품명 홍보 표현", "pass", "홍보성 표현 없음"));

  const dupKw = keywords.filter((k, i) => keywords.indexOf(k) !== i);
  if (keywords.length > 20) {
    checks.push(pfCheck("search_keywords", "검색어", "fail",
      `검색어 ${keywords.length}개 — 최대 20개 초과`, "검색어를 20개 이내로 축소"));
  } else if (!keywords.length) {
    checks.push(pfCheck("search_keywords", "검색어", "warn",
      "검색어 없음 — 검색 노출 약함", "관련 검색어 최대 20개 입력"));
  } else if (dupKw.length) {
    checks.push(pfCheck("search_keywords", "검색어", "warn",
      `중복 검색어: ${[...new Set(dupKw)].join(", ")}`, "중복 검색어 제거"));
  } else {
    checks.push(pfCheck("search_keywords", "검색어", "pass", `검색어 ${keywords.length}개 (최대 20개)`));
  }

  const forbiddenHits = [];
  for (const f of FORBIDDEN_PATTERNS) {
    const m = scanText.match(f.pattern);
    if (m) forbiddenHits.push(`${f.label}: '${m[0]}'`);
  }
  checks.push(forbiddenHits.length
    ? pfCheck("forbidden_words", "금지어", "fail",
        `금지 표현 발견 — ${forbiddenHits.join("; ")}`,
        "플랫폼명/연락처/외부 유도 표현 전부 제거")
    : pfCheck("forbidden_words", "금지어", "pass", "금지 표현 없음"));

  const claimHits = CLAIM_WORDS.filter((w) => scanText.includes(w));
  checks.push(claimHits.length
    ? pfCheck("exaggerated_claims", "과장·효능·의료 표현", "warn",
        `효능/의료 표현 검수 필요: ${[...new Set(claimHits)].join(", ")} — 표시광고 규제 대상일 수 있음`,
        "효능을 단정하는 표현을 사실 기반 스펙 설명으로 교체")
    : pfCheck("exaggerated_claims", "과장·효능·의료 표현", "pass", "효능/의료 표현 없음"));

  const brandNorm = pfNorm(brand);
  const tmHits = KNOWN_BRANDS.filter((b) => {
    const inName = /^[A-Za-z]+$/.test(b)
      ? new RegExp(`(?<![A-Za-z])${b}(?![A-Za-z])`, "i").test(name)
      : name.includes(b);
    if (!inName) return false;
    const bn = pfNorm(b);
    return !(brandNorm && (brandNorm.includes(bn) || bn.includes(brandNorm)));
  });
  const tmReasons = [];
  if (tmHits.length) tmReasons.push(`타사 상표 의심: ${tmHits.join(", ")} (브랜드 필드와 불일치)`);
  if (name.includes("정품") && !brand) tmReasons.push("'정품' 표기인데 브랜드 누락");
  if (tmReasons.length) {
    const compat = name.includes("호환")
      ? " '호환' 표기는 허용될 수 있으나 상표권자 정책 확인 필요." : "";
    checks.push(pfCheck("trademark", "타사 상표", "warn", tmReasons.join("; ") + compat,
      "본인 브랜드 상품이 아니면 상표명 제거 또는 정식 유통 증빙 준비"));
  } else {
    checks.push(pfCheck("trademark", "타사 상표", "pass", "타사 상표 의심 없음"));
  }

  if (!options.length) {
    checks.push(pfCheck("purchase_options", "구매옵션", "warn",
      "구매옵션 누락 — 단일상품도 구매옵션 필요, 누락 시 등록 실패 가능",
      "구매옵션(예: 수량/단일상품 또는 색상·사이즈) 입력"));
  } else {
    const emptyOpts = options.filter((o) => !pfKeywords(o?.values).length);
    const dupVals = [];
    for (const o of options) {
      const vals = pfKeywords(o?.values);
      dupVals.push(...vals.filter((v, i) => vals.indexOf(v) !== i));
    }
    if (emptyOpts.length) {
      checks.push(pfCheck("purchase_options", "구매옵션", "fail",
        `옵션값이 빈 구매옵션: ${emptyOpts.map((o) => pfStr(o?.name) || "(이름 없음)").join(", ")}`,
        "모든 구매옵션에 옵션값 입력"));
    } else if (dupVals.length) {
      checks.push(pfCheck("purchase_options", "구매옵션", "warn",
        `중복 옵션값: ${[...new Set(dupVals)].join(", ")}`, "중복 옵션값 제거"));
    } else {
      checks.push(pfCheck("purchase_options", "구매옵션", "pass",
        `구매옵션 ${options.length}개 정상`));
    }
  }

  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) summary[c.status] += 1;
  const decision = summary.fail ? "fail" : summary.warn ? "warn" : "pass";
  return {
    decision,
    readiness_score: Math.max(0, 100 - summary.fail * 25 - summary.warn * 8),
    product_name: name,
    category,
    checks,
    summary,
    fixes: checks.filter((c) => c.status !== "pass" && c.fix).map((c) => c.fix),
    next_action: decision === "fail"
      ? "fail 항목을 수정한 뒤 다시 사전검수하고 등록하세요."
      : decision === "warn"
        ? "warn 항목을 확인하면 등록할 수 있습니다. 반려 사유가 될 수 있는 항목은 먼저 정리하세요."
        : "사전검수 통과. 등록을 진행하세요.",
  };
}

function validatePreflightInput(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new Error("JSON object body required");
  if (Array.isArray(payload.products)) {
    if (!payload.products.length || !payload.products.every((x) => x && typeof x === "object"))
      throw new Error("products must be a non-empty array of product objects");
    return;
  }
  const p = payload.product && typeof payload.product === "object" ? payload.product : payload;
  if (!pfStr(p.name ?? p.product_name))
    throw new Error("preflight-check requires product name (name or product_name), or products array");
}

function preflightCheck(payload) {
  validatePreflightInput(payload);
  if (Array.isArray(payload.products)) {
    const results = payload.products.map(preflightOne);
    return { checked: results.length, results };
  }
  const p = payload.product && typeof payload.product === "object" ? payload.product : payload;
  return preflightOne(p);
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
    "/v1/preflight-check": ["preflight_coupang_listing", { name: "한일전기 무선 선풍기 BLDC 저소음 탁상용", category: "가전디지털>계절가전>선풍기", brand: "한일전기", gtin: "8801234567893", model_number: "HNF-2026", search_keywords: ["무선선풍기", "탁상용선풍기"], options: [{ name: "색상", values: ["화이트", "블랙"], required: true }], certifications: [{ type: "KC", number: "R-R-HIL-HNF2026" }] }],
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
      "x-guidance": "Start with GET /v1/policy (free) for the policy rules. Paid tools: POST /v1/audit ($0.02; products array or WING csv_base64/csv_text, CP949 or UTF-8), POST /v1/cleanup-export ($0.01; audit items or products + classes), POST /v1/compliance-check ($0.01; product or products), POST /v1/preflight-check ($0.02; pre-registration check of one listing or products batch: brand/GTIN/model, category certifications, name/keyword limits, forbidden & efficacy claims, trademark, purchase options; returns decision pass/warn/fail with per-check fixes). Unpaid requests return HTTP 402 with x402 accepts; pay USDC on Base and retry with the X-PAYMENT header. An Idempotency-Key header makes retries safe. MCP is also available at POST /mcp." },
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
  else if (path === "/v1/preflight-check") validatePreflightInput(payload);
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
- POST ${base}/v1/preflight-check — $0.02. Pre-registration check for one
  listing (or {"products":[...]} batch). Body: {"name","category","brand",
  "gtin","model_number","search_keywords":[max 20],"options":[{name,values,
  required}],"certifications":[{type,number}],"is_parallel_import":bool}.
  Checks brand/GTIN(check digit)/model presence, category-required
  certifications (KC, children KC, food, health food, cosmetics, medical
  device, quasi-drug, import declaration), 100-char name limit, keyword
  limit, forbidden words, exaggerated efficacy/medical claims, suspected
  third-party trademark use, required purchase options. Returns decision
  pass/warn/fail, readiness_score, per-check detail/fix, fixes, next_action.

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
  { name: "preflight_coupang_listing", path: "/v1/preflight-check", price: "$0.02",
    description: "Pre-registration preflight for a Coupang listing before you register it: brand/GTIN(check digit)/model presence, category-required certifications (KC, children KC, food, health food, cosmetics, medical device, quasi-drug, parallel-import declaration), 100-char name limit, max 20 search keywords, forbidden words, exaggerated efficacy/medical claims, suspected third-party trademark use, required purchase options. Returns decision pass/warn/fail, readiness score, per-check fixes and next_action. Accepts one listing or a products batch. Price: $0.02 via x402 (USDC on Base).",
    inputSchema: null },
];
for (const t of MCP_TOOLS) if (!t.inputSchema) t.inputSchema = SCHEMAS[t.path]?.input || { type: "object", properties: {} };
function runMcpTool(name, args) {
  if (name === "get_coupang_policy_rules") return POLICY;
  if (name === "audit_coupang_catalog") return audit(args || {});
  if (name === "check_listing_compliance") return complianceCheck(args || {});
  if (name === "preflight_coupang_listing") return preflightCheck(args || {});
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
          description: "Coupang seller API: catalog audit (option limits, 13-month unsold deletion risk, zombie options, thumbnail compliance) and pre-registration listing preflight (certifications, GTIN, forbidden/efficacy claims, trademark, purchase options).",
          url: base,
          version: "1.0.0",
          capabilities: [...Object.keys(DESCRIPTIONS), "/v1/policy"],
          endpoints: { policy: `${base}/v1/policy`, audit: `${base}/v1/audit`,
            cleanup_export: `${base}/v1/cleanup-export`, compliance_check: `${base}/v1/compliance-check`, preflight_check: `${base}/v1/preflight-check`, mcp: `${base}/mcp` },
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
        else if (path === "/v1/preflight-check") response = json(200, preflightCheck(payload));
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
