# Coupang Seller Guard — Cloudflare Worker 배포 안내

GitHub 없이 Cloudflare 대시보드에 `worker.js` 코드를 붙여넣어 배포하는 방법입니다.
단일 파일, 의존성 없음. 무료 플랜으로 충분합니다 (하루 10만 요청).

## 1. Cloudflare 가입

1. https://dash.cloudflare.com/sign-up 접속
2. 이메일 + 비밀번호로 가입, 이메일 인증 완료
   - Google 계정으로도 가입할 수 있습니다.

## 2. Worker 만들기

1. 왼쪽 메뉴 **Workers & Pages** 클릭
2. **Create application** → **Create Worker** 선택
3. 이름 입력 (예: `coupang-seller-guard`) → **Deploy** (기본 코드로 먼저 배포)
   - 주소가 `https://coupang-seller-guard.<계정서브도메인>.workers.dev` 형태로 생깁니다.

## 3. 코드 붙여넣기

1. 배포된 Worker 페이지에서 **Edit code** 클릭
2. 편집기에 있는 기본 코드를 전부 지우고, `worker.js` 파일 내용을 통째로 붙여넣기
3. 오른쪽 위 **Deploy** 클릭

## 4. 환경변수 설정 (중요)

Worker 페이지 → **Settings** → **Variables and Secrets** → **Add** 로 아래를 추가합니다.
설정 후에는 다시 **Deploy** 해야 적용됩니다.

| 변수 | 값 | 설명 |
|---|---|---|
| `PAY_TO_ADDRESS` | 본인 Base 지갑 주소 | USDC 결제 수령 주소. 코드에 하드코딩하지 않습니다. |
| `X402_SANDBOX` | `true` | 테스트 단계용. `X-PAYMENT: test-paid` 헤더로 결제 통과. **실결제 전환 시 삭제** |
| `FACILITATOR_URL` | x402 facilitator 주소 | 실결제 검증용. 샌드박스 단계에서는 불필요 |
| `X402_ENABLED` | `false` | 결제 게이트 완전 해제 (개발용, 운영에서는 설정하지 않음) |

## 5. 동작 확인

브라우저나 터미널에서 확인합니다. `<주소>`는 배포된 Worker 주소로 바꿉니다.

```bash
# 무료 정책 조회
curl https://<주소>/v1/policy

# 결제 없이 감사 요청 → 402 + accepts 배열이 와야 정상
curl -X POST https://<주소>/v1/audit -H "Content-Type: application/json" \
  -d '{"products":[{"product_id":"1","name":"테스트","status":"품절","options_count":30,"last_sold_date":"2024-01-01"}]}'

# 샌드박스 결제 헤더로 감사 요청 → 분류 결과 JSON
curl -X POST https://<주소>/v1/audit -H "Content-Type: application/json" \
  -H "X-PAYMENT: test-paid" \
  -d '{"reference_date":"2026-12-17","products":[{"product_id":"1","name":"테스트","status":"품절","options_count":30,"last_sold_date":"2024-01-01"}]}'

# 디스커버리 파일
curl https://<주소>/.well-known/x402
curl https://<주소>/llms.txt
```

## 엔드포인트

| 경로 | 가격 | 설명 |
|---|---|---|
| `GET /v1/policy` | 무료 | 쿠팡 옵션 한도 정책 JSON |
| `POST /v1/audit` | $0.02 | 카탈로그 감사 (products 배열 / csv_text / csv_base64 CP949·UTF-8) |
| `POST /v1/cleanup-export` | $0.01 | WING 정리용 CSV (UTF-8 BOM, base64 반환. `?download=1`이면 파일 직접 다운로드) |
| `POST /v1/compliance-check` | $0.01 | 상품명·대표이미지 단속 위험 점수 |
| `GET /.well-known/x402` | 무료 | x402 디스커버리 |
| `GET /.well-known/agent-card.json` | 무료 | 에이전트 카드 |
| `GET /llms.txt` | 무료 | LLM용 API 설명서 |

결제: x402 exact 스킴, Base 메인넷 USDC. 미결제 요청은 HTTP 402와 `accepts` 배열을 반환합니다.

## 실결제 전환 체크리스트

1. `PAY_TO_ADDRESS`에 실제 Base 지갑 주소 설정 확인
2. `X402_SANDBOX` 변수 삭제
3. `FACILITATOR_URL` 설정 (예: Coinbase CDP facilitator)
4. 본인 지갑으로 $0.02 실결제 1회 테스트 → 지갑에 USDC 입금 확인
5. x402 Bazaar / MCP 디렉토리(Smithery, Glama, PulseMCP)에 Worker 주소 등록

## 참고

- Python 버전(`src/app.py`)과 로직 동일. 차이: cleanup-export는 CSV만 지원 (XLSX 없음).
- 대표이미지 규정 시행일(2026-11-19)은 등록 전 WING 공지로 재확인하세요.
- 커스텀 도메인을 붙이려면 Cloudflare에 도메인을 등록한 뒤 Worker 설정 → Domains & Routes에서 연결합니다. `workers.dev` 주소만으로도 동작합니다.
