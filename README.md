# BYOK Router

개인 **API 키·한도 라우터**. 구독 계정을 넘기는 대신, 각자 발급받은 API 키를 안전하게 보관하고 남은 한도에 따라 자동으로 슬롯을 골라 호출합니다. 실패한 슬롯은 쿨다운으로 격리하고 다음 건강한 슬롯으로 폴백합니다.

> **Phase 1 (Core MVP)** — 완전 무료 스택(Vercel Hobby + Firebase Spark 호환)을 전제로 만든 코어입니다.
> 환경변수가 하나도 없어도 인메모리 + 모의 업스트림으로 100% 동작합니다.

## 무엇이 들어 있나

| 영역 | 구현 |
| --- | --- |
| 암호화 | `src/lib/crypto.ts` — 2단 봉투 암호화(AES-256-GCM), 레코드별 DEK, KEK 랩핑, 마스킹, 키 지문 |
| 라우팅 | `src/lib/router-engine.ts` — 개인 우선 → 잔여 비율 → 풀 가중치 → 분당/일일 캡 → **업스트림 잔여 한도 선제 회피** |
| 한도 헤더 | `src/lib/rate-limits.ts` — `x-ratelimit-remaining-requests/tokens`, `anthropic-ratelimit-*`, `ratelimit-*`, `retry-after`, 리셋 시각(ISO·초·`1m30s`) 파싱 |
| 장애 대응 | 429·408·5xx 지수 백오프(1s→5m) 또는 `retry-after`/리셋 시각 중 긴 쪽, 401·403 키 오류 15분, 요청 내 폴백(최대 4회) |
| SSRF | `src/lib/ssrf-guard.ts` — 공식 호스트·경로 화이트리스트, 사설 IP/메타데이터/리다이렉트 차단, DNS 재확인 |
| 프록시 | `app/api/v1/proxy` — 캡 → 복호화 → 호출 → 즉시 폐기, 본문 해시만 감사 기록 |
| 슬롯 | `app/api/slots` — 등록/조회/킬 스위치/쿨다운 해제/삭제 |
| 감사 | `src/lib/audit.ts` — 해시 체인, 요청 본문 미저장 |
| 인증 | `src/lib/auth.ts` — `BYOK_ADMIN_PASSWORD` 잠금, HMAC-SHA256 세션 쿠키(HttpOnly·SameSite=Lax·Secure), 로그인 시도 제한 |
| UI | `/` 대시보드(로그인 잠금·슬롯 카드·게이지·킬 스위치·시뮬레이터), `/architecture`, `/roadmap` |
| 저장소 | 기본 인메모리, `FirestoreSlotRepository`(REST) — 자격증명 넣으면 자동 전환, 서비스 계정 JWT→OAuth 토큰 자동 갱신 |

## 빠른 시작

```bash
npm install
npm run dev        # http://localhost:3000 (환경변수 0개 = 로컬 데모 모드)
npm run verify     # tsc --noEmit && vitest run && next build
```

공개 배포나 관리자 잠금이 필요하면 `.env.local` 에 `BYOK_ADMIN_PASSWORD`(필수)와
`BYOK_MASTER_KEY`·`BYOK_SESSION_SECRET`(권장)을 넣습니다. Firestore 영속화는
`FIREBASE_PROJECT_ID` + `FIREBASE_SERVICE_ACCOUNT_JSON` 으로 켜집니다.

Node 22 기준입니다(이 워크스페이스에서는 `work/tools/node-v22.20.0-linux-x64`).

## 환경변수

`.env.example` 참고.

| 변수 | 기본 | 설명 |
| --- | --- | --- |
| `BYOK_LIVE_PROXY` | `0` | `1` + 마스터 키가 있으면 실제 provider 호출 |
| `BYOK_MASTER_KEY` | (없음) | 32바이트 base64 또는 64자 hex. 없으면 로컬 데모 KEK 유도 |
| `BYOK_DEMO_SEED` | `1` | 인메모리 데모 슬롯 4개 시드 |
| `BYOK_ADMIN_PASSWORD` | (없음) | 값이 있으면 관리자 로그인 잠금. 없으면 로컬 데모 모드 |
| `BYOK_SESSION_SECRET` | (없음) | 세션 서명 키(권장). 없으면 `BYOK_MASTER_KEY` → 비밀번호 순으로 유도 |
| `BYOK_INSECURE_COOKIES` | (없음) | `1` 이면 Secure 없이 쿠키 발급(http 로컬 확인 전용) |
| `FIREBASE_PROJECT_ID` | (없음) | Firestore 사용 시 |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | (없음) | 서비스 계정 JSON(권장). RS256 JWT→OAuth 토큰 자동 발급·갱신 |
| `FIREBASE_ACCESS_TOKEN` | (없음) | 고정 액세스 토큰(단명, 운영 비권장) |
| `FIREBASE_API_KEY` | (없음) | Web API 키만 쓸 때(`?key=`). 규칙이 공개일 때만 동작 |
| `FIRESTORE_EMULATOR_HOST` | (없음) | 로컬 에뮬레이터 |

마스터 키 생성:

```bash
openssl rand -base64 32
```

## API

```bash
# 상태 (공개)
curl localhost:3000/api/health

# 관리자 로그인 — BYOK_ADMIN_PASSWORD 설정 시 필수. 쿠키를 저장해 이후 요청에 쓴다.
curl -c cookies.txt -X POST localhost:3000/api/auth/login \
  -H 'content-type: application/json' -d '{"password":"..."}'
curl -b cookies.txt localhost:3000/api/auth/session

# 슬롯 등록 (키는 서버에서 봉인, 응답엔 마스킹만)
curl -b cookies.txt -X POST localhost:3000/api/slots \
  -H 'content-type: application/json' \
  -d '{"providerId":"openai","label":"내 키","apiKey":"sk-...","monthlyQuota":1000}'

# 라우팅 (데모 모드에서는 429 주입으로 폴백 확인)
curl -b cookies.txt -X POST localhost:3000/api/v1/proxy \
  -H 'content-type: application/json' \
  -d '{"providerId":"openai","prompt":"hello","simulate":{"failures":[429]}}'

# 감사 체인
curl -b cookies.txt localhost:3000/api/v1/audit

# 로그아웃(쿠키 만료)
curl -b cookies.txt -X POST localhost:3000/api/auth/logout
```

`BYOK_ADMIN_PASSWORD` 가 설정된 상태에서 세션 없이 `/api/slots`, `/api/slots/[id]`,
`/api/slots/[id]/cooldown`, `/api/v1/proxy`, `/api/v1/audit` 를 호출하면 `401 auth_required` 입니다.
`/api/health`, `/api/auth/*`, 정적 페이지(`/`, `/architecture`, `/roadmap`)는 공개입니다.

지원 provider: OpenAI, Anthropic, Google Gemini, Groq, OpenRouter, Kakao. 각 provider 의 공식 호스트와 허용 path 만 통과합니다.

### Firestore 규칙

`firestore.rules` 는 클라이언트 접근을 전부 닫습니다(서버 서비스 계정만 통과). Firebase 콘솔 또는
`firebase deploy --only firestore:rules` 로 배포하세요. Web API 키만 쓰는 모드는 규칙이 공개여야
동작하므로 테스트용으로만 사용합니다.

## 보안 모델

- **키 원문**은 저장소·응답·감사 로그·에러 메시지에 남지 않습니다. 응답에는 `sk-...wxyz` 형태의 마스킹과 지문만 나갑니다.
- **마스터 키(KEK)** 는 코드/DB에 저장하지 않고 서버 환경변수로만 받습니다. 교체 시 `wrappedDek` 만 다시 감싸면 됩니다.
- **SSRF**: URL 입력을 받지 않고 `providerId + path` 만 받습니다. 호스트는 고정, 스킴 https·포트 443, 리다이렉트 금지, 사설 IP/메타데이터 차단, 라이브 모드에서 DNS 해석 결과까지 검사합니다.
- **폭주 방어**: 슬롯별 분당/일일 상한, 요청당 시도 4회, 본문 256KB 상한.
- **업스트림 한도 신호**: 응답 헤더만 읽습니다(본문·계정 정보 없음). `retry-after`·리셋 시각은 최대 6시간으로 자르고, 리셋 시각이 지난 스냅샷은 무시합니다. 잔여 0 또는 임박(요청 1회·토큰 2,000 이하) 슬롯은 429를 맞기 전에 다음 후보로 미룹니다.
- **감사**: `sha256(prevHash + fields)` 체인. 본문은 해시·길이만.
- **관리자 세션**: `BYOK_ADMIN_PASSWORD` 로 잠그고, 세션은 HMAC-SHA256 서명 토큰을 HttpOnly·SameSite=Lax·Secure 쿠키로만 내려보냅니다. 비밀번호·서명 비교는 `timingSafeEqual`, 로그인 실패는 5분에 8회로 제한. `BYOK_ADMIN_PASSWORD` 가 없으면 대시보드에 "인증 미설정(로컬 데모 모드)" 경고가 상시 표시됩니다.

## 정직한 한계

- 인메모리 저장소는 서버리스 인스턴스마다 분리됩니다. 실사용 전 Firestore 전환이 필요합니다.
- Firestore 어댑터는 REST + 서비스 계정 JWT→OAuth 토큰 자동 갱신까지 구현되어 있습니다. 실제 프로젝트에 붙여 CRUD 를 확인하는 것은 배포 단계의 일입니다.
- Web API 키만 쓰는 모드는 Firebase 규칙이 공개(test mode)여야 동작합니다. 운영에서는 서비스 계정으로 규칙을 `request.auth != null` 로 잠그세요.
- 세션은 무상태 토큰이라 서버 쪽 강제 폐기(즉시 로그아웃 전파)와 기기별 토큰은 2단계입니다. 비밀번호를 바꾸면 기존 세션은 서명이 맞지 않아 즉시 무효가 됩니다.
- 스트리밍(SSE) 패스스루, 사용량 자동 동기화, 조직 권한, 키 로테이션 UI는 2단계입니다.
- 한도 헤더는 provider가 실제로 내려줄 때만 유효합니다. 헤더가 없는 provider(예: Gemini 일부 경로)는 기존처럼 429 응답 기반 쿨다운으로 동작합니다. 사용량 대시보드 API와의 동기화는 2단계입니다.
- **PQC TLS 는 구현되어 있지 않습니다.** 전송 보호는 플랫폼 TLS 1.3 에 의존하며, 하이브리드 키 교환 적용은 런타임 지원 확인 후 검토합니다.
- 2층 공유 풀은 인터페이스(`tier`, `weight`)만 준비되어 있고, 약관 검토 전에는 운영하지 않습니다.

## 검증

```bash
npm run verify
```

- `crypto.test.ts` — 봉투 왕복, 변조 감지, KEK 불일치, 마스킹, 지문, 리댁션
- `router-engine.test.ts` — 우선순위, 풀 가중 분포, 쿨다운/백오프, 캡, 폴백, 잔여 0/임박 선제 회피, retry-after 반영
- `rate-limits.test.ts` — 기간·HTTP-date·ISO·epoch 파싱, 상한 절단, 잔여 0/임박 판정, 스냅샷 신선도
- `ssrf-guard.test.ts` — 사설 IP, 호스트/경로 화이트리스트, 인코딩 우회, DNS 재바인딩
- `proxy.test.ts` — 성공/429 폴백/전량 실패/키오류/캡/킬 스위치/본문 미저장/retry-after·선제 쿨다운
- `api.test.ts` — 라우트 핸들러 통합(등록·중복·킬 스위치·쿨다운 해제·프록시·감사)
- `auth.test.ts` — 비밀번호 상수 시간 비교, 세션 서명·변조·만료, 쿠키 속성, 시도 제한
- `auth-api.test.ts` — 미인증 401, 로그인 후 200, 잘못된 비밀번호 거부, 로그아웃, 데모 모드
- `firebase-auth.test.ts` — 서비스 계정 파싱, RS256 JWT 검증, OAuth 토큰 캐시·동시 요청·실패 처리
- `firestore.test.ts` — REST 인코딩 왕복, API 키/서비스 계정/고정 토큰 모드, updateMask, 404·403 처리
