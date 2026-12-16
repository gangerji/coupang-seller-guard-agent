# Coupang Seller Guard Agent API

> Audit a Coupang seller catalog against the 2026-12-14 listing-quantity limit policy and generate a WING cleanup file — deterministic JSON for agents, paid per call via x402 (USDC on Base).

- **Live API:** https://coupang-seller-guard.carisdevil.workers.dev
- **x402 discovery:** https://coupang-seller-guard.carisdevil.workers.dev/.well-known/x402
- **Agent card:** https://coupang-seller-guard.carisdevil.workers.dev/.well-known/agent-card.json
- **Policy (free):** `GET https://coupang-seller-guard.carisdevil.workers.dev/v1/policy`

## MCP connection

```json
{
  "mcpServers": {
    "coupang-seller-guard": {
      "url": "https://coupang-seller-guard.carisdevil.workers.dev/mcp",
      "transport": "streamable-http"
    }
  }
}
```

## x402 pricing (USDC on Base)

| Tool | Endpoint | Price |
|---|---|---:|
| get_coupang_policy_rules | `GET /v1/policy` | Free |
| audit_coupang_catalog | `POST /v1/audit` | $0.02 |
| generate_wing_cleanup_file | `POST /v1/cleanup-export` | $0.01 |
| check_listing_compliance | `POST /v1/compliance-check` | $0.01 |

Unpaid calls return HTTP 402 with x402 `accepts` metadata including input/output schemas.

---

# Coupang Seller Guard Agent API & MCP

쿠팡 셀러 카탈로그를 2026-12-14 시행 등록 수량 한도 정책 기준으로 진단하는
에이전트용 API/MCP 서버. 정책 근거는 쿠팡 개발자센터 공지
"등록 상품 수량 한도 정책 변경"(2026-12-17 확인).

- 누적 옵션 한도 구간 1만~50만, 주간 신규 기본 1,000옵션
- 13개월 미판매 자동삭제 대상, 품절/판매중지 좀비 옵션(한도 포함)
- 대표이미지 문구/로고 단속 위험
- WING 엑셀/CP949 CSV 한글 헤더 자동 매핑, 옵션 단위 행 그룹핑
- x402 건당 결제(USDC on Base), MCP 도구 4개

의존성 없음(Python 3.10+ 표준 라이브러리만).

## 실행

```bash
# 로컬 테스트 (샌드박스 결제: X-PAYMENT: test-paid)
PAY_TO_ADDRESS=0xYourBaseWallet X402_SANDBOX=true python3 src/app.py
# → http://localhost:8080

# MCP (stdio)
python3 src/mcp_server.py

# 테스트
python3 tests/test_core.py
```

환경변수:

| 변수 | 설명 |
|---|---|
| `PAY_TO_ADDRESS` | USDC 수령 Base 지갑 주소. **코드에 하드코딩 금지**, 환경변수로만 |
| `PORT` | 기본 8080 |
| `X402_SANDBOX` | `true`면 `X-PAYMENT: test-paid` 헤더로 통과 (테스트 전용) |
| `X402_ENABLED` | `false`면 결제 게이트 비활성 (로컬 개발 전용) |
| `FACILITATOR_URL` | 실결제 검증/정산용 x402 facilitator 베이스 URL |
| `PUBLIC_BASE_URL` | 디스커버리 파일에 쓸 공개 오리진 |

## 엔드포인트

| 엔드포인트 | 가격 | 설명 |
|---|---:|---|
| `GET /v1/policy` | 무료 | 정책 규칙 JSON (유입/신뢰용) |
| `POST /v1/audit` | $0.02 | 카탈로그 진단: 한도 점유율, critical/zombie/heavy/ok 분류 |
| `POST /v1/cleanup-export` | $0.01 | WING 정리 파일 CSV(UTF-8 BOM)/XLSX 생성 |
| `POST /v1/compliance-check` | $0.01 | 상품명·옵션·대표이미지 단속 위험 점수 |
| `GET /.well-known/x402` | 무료 | x402 디스커버리 |
| `GET /.well-known/agent-card.json` | 무료 | 에이전트 카드 |
| `GET /llms.txt` | 무료 | LLM용 API 설명서 |

audit 요청 예시: `examples/sample_audit_request.json`.
CSV 입력은 `{"csv_base64": "..."}` (CP949/UTF-8 자동 판별) 또는
`{"csv_text": "..."}`, 원본 CSV 본문도 허용.
한도 구간은 `tier_limit` 직접 지정 또는 `gmv_90d_krw`/`sales_90d_total`로 자동 산정.

결제 없이 유료 엔드포인트를 호출하면 HTTP 402와 `accepts` 배열
(scheme exact, network base-mainnet, USDC, payTo)을 반환한다.

## MCP 도구

`get_coupang_policy_rules`, `audit_coupang_catalog`,
`generate_wing_cleanup_file`, `check_listing_compliance`.
로컬 MCP 호출은 과금되지 않는다. 과금은 HTTP x402 또는 Apify PPE에서.

Claude Desktop 등 MCP 클라이언트 설정 예:

```json
{"mcpServers": {"coupang-seller-guard": {
  "command": "python3", "args": ["/path/to/src/mcp_server.py"]}}}
```

## 배포

### Railway / Render (Docker)
포함된 `Dockerfile` 사용. 환경변수 `PAY_TO_ADDRESS`, `FACILITATOR_URL`,
`PUBLIC_BASE_URL` 설정. `X402_SANDBOX`는 설정하지 않는다(실결제 모드).

### Cloudflare Workers
이 구현은 Python이라 Workers에 직접 못 올린다. Workers로 가려면
`src/core.py` 로직을 TypeScript로 포팅하거나, Python 서버를
Railway/Render/Fly.io에 올리고 Workers를 프록시로 두는 방식 권장.

## 등록 체크리스트 (배포 후, 사용자 승인 필요)

1. **Apify Store**: Actor로 패키징 → `apify push` → Console에서
   Pay-Per-Event 활성화, 이벤트 단가 입력
   (`catalog-audit` $0.02, `cleanup-export` $0.01, `compliance-check` $0.01)
   → MCP 호환 태그 설정.
2. **x402 Bazaar**: HTTPS 도메인 배포 → `/.well-known/x402` 확인 →
   본인 테스트 지갑으로 1회 실결제 통과해 facilitator/Bazaar 카탈로그 등재 확인.
3. **MCP 디렉토리**: Smithery / Glama / PulseMCP에 Remote MCP URL과
   `agent-card.json` 제출.

## 주의

- 대표이미지 규정 시행일(2026-11-19)은 스펙 기준값이다. 등록 전 WING 공지 원문으로 재확인할 것.
- 진단 결과는 정책 기준 분류이며, 실제 삭제 여부는 쿠팡의 월별 재산정과
  유예 기간 적용에 따라 달라진다. 시즌 상품은 삭제 전 재등록 비용을 고려할 것.
- 실제 배포/결제/등록은 이 저장소 범위 밖이며 사용자 승인이 필요하다.
