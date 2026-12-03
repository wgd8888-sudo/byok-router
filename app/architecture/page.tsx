import {
  ArrowRight,
  Boxes,
  Clock,
  Database,
  FileCode2,
  Fingerprint,
  Gauge,
  KeyRound,
  Layers,
  Lock,
  Network,
  ScanEye,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { pageMetadata } from "@/src/lib/site";

export const metadata = pageMetadata({
  title: "아키텍처 — BYOK Router",
  description: "2단 봉투 암호화, 적응형 라우팅, SSRF 가드, 감사 해시 체인의 실제 구현 구조.",
  path: "/architecture",
});

function Section({
  id,
  eyebrow,
  title,
  description,
  children,
}: {
  id?: string;
  eyebrow: string;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="scroll-mt-24" id={id}>
      <p className="mono text-[11px] uppercase tracking-[0.2em] text-accent">{eyebrow}</p>
      <h2 className="mt-2 text-2xl font-bold tracking-tight">{title}</h2>
      {description ? <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">{description}</p> : null}
      <div className="mt-6">{children}</div>
    </section>
  );
}

function Panel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-2xl border border-line bg-panel p-5 ${className}`}>{children}</div>;
}

function Step({ index, title, body }: { index: number; title: string; body: string }) {
  return (
    <div className="relative rounded-2xl border border-line bg-panel p-4">
      <span className="mono absolute -top-2.5 left-4 rounded-md bg-accent px-1.5 py-0.5 text-[10px] font-bold text-white">
        {String(index).padStart(2, "0")}
      </span>
      <p className="mt-1 text-sm font-semibold">{title}</p>
      <p className="mt-1 text-xs leading-relaxed text-muted">{body}</p>
    </div>
  );
}

export default function ArchitecturePage() {
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 pt-10">
      <header className="relative overflow-hidden rounded-3xl border border-line bg-panel p-6 md:p-10">
        <div className="grid-backdrop pointer-events-none absolute inset-0" />
        <div className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-emerald-400/15 blur-3xl" />
        <div className="relative max-w-3xl space-y-4">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent">
            <Layers className="h-3.5 w-3.5" /> ARCHITECTURE · PHASE 1
          </span>
          <h1 className="text-3xl font-bold leading-tight tracking-tight md:text-4xl">
            설계는 단순하게, 경계는 두껍게.
          </h1>
          <p className="text-sm leading-relaxed text-muted">
            이 라우터는 URL 을 대신 열어 주는 프록시가 아니라, <strong className="text-ink">미리 등록한 공식 엔드포인트</strong>
            로만 나가는 키 게이트웨이입니다. 키는 암호문으로만 저장되고, 남은 한도에 따라 슬롯을 고르며, 실패한 슬롯은
            스스로 빠집니다.
          </p>
          <div className="flex flex-wrap gap-2 text-[11px]">
            {[
              "AES-256-GCM envelope",
              "per-record DEK",
              "host allowlist",
              "exponential cooldown",
              "hash-chained audit",
            ].map((chip) => (
              <span className="mono rounded-full border border-line bg-panel-2 px-2.5 py-1 text-muted" key={chip}>
                {chip}
              </span>
            ))}
          </div>
        </div>
      </header>

      <div className="mt-14 space-y-16">
        <Section
          eyebrow="request path"
          title="요청이 지나는 길"
          description="모든 단계는 서버에서만 일어나며, 클라이언트는 어떤 호스트로 나가는지도 지정할 수 없습니다."
        >
          <div className="grid gap-3 lg:grid-cols-3">
            <Panel className="lg:col-span-3">
              <div className="flex flex-col items-stretch gap-2 text-xs md:flex-row md:items-center">
                {[
                  { icon: <Terminal className="h-4 w-4" />, title: "대시보드 / CLI", sub: "provider + path 만 전송" },
                  { icon: <Server className="h-4 w-4" />, title: "Route Handler", sub: "본문 검증 · 크기 상한" },
                  { icon: <Workflow className="h-4 w-4" />, title: "라우터 엔진", sub: "캡 · 쿨다운 · 가중치" },
                  { icon: <ScanEye className="h-4 w-4" />, title: "SSRF 가드", sub: "호스트·경로·DNS 재확인" },
                  { icon: <Lock className="h-4 w-4" />, title: "봉투 복호화", sub: "요청 직전에만" },
                  { icon: <Network className="h-4 w-4" />, title: "공식 엔드포인트", sub: "HTTPS · 리버스 프록시 없음" },
                ].map((node, index) => (
                  <div className="flex flex-1 items-center gap-2" key={node.title}>
                    <div className="min-w-0 flex-1 rounded-xl border border-line bg-panel-2 p-3">
                      <div className="mb-1.5 inline-flex h-7 w-7 items-center justify-center rounded-lg bg-accent-soft text-accent">
                        {node.icon}
                      </div>
                      <p className="truncate text-[12px] font-semibold">{node.title}</p>
                      <p className="text-[10px] leading-snug text-muted">{node.sub}</p>
                    </div>
                    {index < 5 ? <ArrowRight className="hidden h-3.5 w-3.5 shrink-0 text-muted md:block" /> : null}
                  </div>
                ))}
              </div>
            </Panel>
            <Panel>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Fingerprint className="h-4 w-4 text-accent" /> 감사 체인
              </div>
              <p className="text-xs leading-relaxed text-muted">
                시도·폴백·차단·성공마다 항목을 추가하고, 항목 해시는 <span className="mono">sha256(prevHash + fields)</span>
                로 계산합니다. 본문은 저장하지 않고 해시·길이만 남깁니다.
              </p>
            </Panel>
            <Panel>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Gauge className="h-4 w-4 text-accent" /> 폭주 방어
              </div>
              <p className="text-xs leading-relaxed text-muted">
                슬롯별 분당·일일 상한과 요청당 최대 시도 횟수(4)를 함께 적용합니다. 상한에 걸린 슬롯은 후보에서 빠지고
                다른 슬롯으로 넘어갑니다.
              </p>
            </Panel>
            <Panel>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Clock className="h-4 w-4 text-accent" /> 실패 격리
              </div>
              <p className="text-xs leading-relaxed text-muted">
                429·408·5xx 는 재시도 가능, 401·403 은 키 오류(15분), 그 외 4xx 는 즉시 종료. 재시도 가능 실패는
                1s→2s→4s… 최대 5분 쿨다운을 걸되, 응답 헤더의 retry-after·리셋 시각이 더 길면 그쪽을 따릅니다.
              </p>
            </Panel>
          </div>
        </Section>

        <Section
          eyebrow="crypto"
          title="2단 봉투 암호화"
          description="마스터 키(KEK)는 코드·DB에 저장하지 않습니다. 레코드마다 새 DEK 를 만들고, DEK 만 KEK 로 감쌉니다."
        >
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel>
              <div className="space-y-3">
                <div className="rounded-xl border border-accent/30 bg-accent-soft p-3">
                  <p className="mono text-[10px] uppercase tracking-wider text-accent">KEK · 32 bytes</p>
                  <p className="mt-1 text-sm font-semibold">BYOK_MASTER_KEY (환경변수)</p>
                  <p className="mt-1 text-[11px] text-muted">로테이션 시 이 값만 바꾸고 wrappedDek 를 다시 감싼다.</p>
                </div>
                <div className="flex justify-center text-muted">
                  <ArrowRight className="h-4 w-4 rotate-90" />
                </div>
                <div className="rounded-xl border border-line bg-panel-2 p-3">
                  <p className="mono text-[10px] uppercase tracking-wider text-muted">wrap → DEK · 32 bytes</p>
                  <p className="mt-1 text-sm font-semibold">레코드마다 crypto.randomBytes(32)</p>
                  <p className="mt-1 text-[11px] text-muted">IV 재사용 문제를 구조적으로 제거한다.</p>
                </div>
                <div className="flex justify-center text-muted">
                  <ArrowRight className="h-4 w-4 rotate-90" />
                </div>
                <div className="rounded-xl border border-line bg-panel-2 p-3">
                  <p className="mono text-[10px] uppercase tracking-wider text-muted">encrypt → secret</p>
                  <p className="mt-1 text-sm font-semibold">API 키 원문 · AES-256-GCM</p>
                  <p className="mt-1 text-[11px] text-muted">복호화 값은 요청 헤더를 만든 직후 참조를 버린다.</p>
                </div>
              </div>
            </Panel>

            <div className="space-y-4">
              <Panel>
                <p className="mb-2 text-sm font-semibold">저장되는 레코드 모양</p>
                <pre className="mono overflow-x-auto rounded-xl bg-[#0a0f1c] p-3 text-[11px] leading-relaxed text-emerald-300 dark:bg-[#04070e]">
{`{
  v: 1,
  kekId: "a1b2c3d4e5f6",
  wrappedDek: { iv, tag, ciphertext },
  data:       { iv, tag, ciphertext },
  fingerprint: "9f2c…",   // HMAC-SHA256 앞 16자
  createdAt: "2026-11-30T…"
}`}
                </pre>
                <p className="mt-2 text-[11px] leading-relaxed text-muted">
                  평문 필드는 존재하지 않습니다. 마스킹 값(<span className="mono">sk-...wxyz</span>)과 지문만 밖으로
                  나갑니다.
                </p>
              </Panel>
              <Panel>
                <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
                  <KeyRound className="h-4 w-4 text-accent" /> 왜 2단인가
                </p>
                <ul className="space-y-1.5 text-xs leading-relaxed text-muted">
                  <li>· 마스터 키 하나로 모든 키를 직접 암호화하면, 로테이션 때 전체 재암호화가 필요합니다.</li>
                  <li>· 봉투 구조에서는 <span className="mono">wrappedDek</span> 만 다시 감싸면 끝입니다.</li>
                  <li>· 레코드별 DEK 는 유출 범위를 한 슬롯으로 좁힙니다.</li>
                  <li>· GCM 인증 태그 덕분에 변조된 암호문은 복호화 단계에서 거부됩니다.</li>
                </ul>
              </Panel>
            </div>
          </div>
        </Section>

        <Section
          eyebrow="router"
          title="적응형 하이브리드 라우팅 4단계"
          description="개인 슬롯을 먼저 쓰되, 남은 비율이 높은 쪽을 고르고, 실패는 쿨다운으로 격리하며, 풀 확장은 가중치 인터페이스로 열어 둡니다."
        >
          <div className="grid gap-3 md:grid-cols-2">
            <Step
              index={1}
              title="본인 슬롯 우선 소진"
              body="tier=personal 슬롯을 잔여 한도 비율 내림차순으로 정렬합니다. 동률이면 사용량이 적은 쪽, 그다음 생성 순."
            />
            <Step
              index={2}
              title="잔여 비율 가중 배분"
              body="pool 슬롯은 weight × (0.25 + 0.75×잔여비율) 로 추첨 순서를 정합니다. 2층 공유 풀을 붙일 때 그대로 쓰는 인터페이스입니다."
            />
            <Step
              index={3}
              title="헬스·쿨다운 우회"
              body="응답 헤더의 잔여 한도가 0 또는 임박이면 429를 맞기 전에 다음 후보로 미루고, 실패 시에는 retry-after·리셋 시각과 지수 백오프 중 긴 쪽만큼 쿨다운합니다(최대 4회 폴백)."
            />
            <Step
              index={4}
              title="폭주·무한루프 캡"
              body="분당/일일 호출 상한과 요청당 시도 상한을 함께 검사합니다. 상한에 걸린 슬롯은 후보에서 제외되어 루프가 끝납니다."
            />
          </div>
          <Panel className="mt-3">
            <pre className="mono overflow-x-auto text-[11px] leading-relaxed text-muted">
{`plan = planRoute(slots, { now, random, providerId })
for attempt of plan.candidates.slice(0, 4):
    key    = openSecret(slot.envelope, kek)     // 요청 직전에만
    res    = transport({ url, headers })        // redirect: "error"
    limits = parseRateLimitHeaders(res.headers) // 잔여 0·retry-after
    if 2xx:        applySuccess(slot, limits); return
    if 429/5xx:    applyFailure(slot, max(backoff, limits.wait))
    if 401/403:    applyFailure(slot)  // 15m, 다음 슬롯
    if 기타 4xx:    즉시 반환 (재시도 무의미)`}
            </pre>
          </Panel>
        </Section>

        <Section
          eyebrow="ssrf"
          title="SSRF 방어: 주소를 받지 않는다"
          description="가장 강한 방어는 입력 자체를 없애는 것입니다. 요청은 providerId 와 허용된 path 만 받습니다."
        >
          <div className="overflow-hidden rounded-2xl border border-line bg-panel">
            <table className="w-full text-left text-xs">
              <thead className="bg-panel-2 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-4 py-3 font-medium">검사</th>
                  <th className="px-4 py-3 font-medium">차단 예</th>
                  <th className="px-4 py-3 font-medium">코드</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {[
                  ["스킴·포트", "http://, :8443", "scheme_not_allowed / port_not_allowed"],
                  ["호스트 화이트리스트", "api.openai.com.evil.example", "host_not_allowlisted"],
                  ["사설 IP·메타데이터", "127.0.0.1, 169.254.169.254, ::1", "private_address"],
                  ["인증정보 포함 URL", "https://user:pass@…", "credentials_in_url"],
                  ["경로 상위 이동", "/v1/../../admin, %2e%2e", "path_not_allowed"],
                  ["리다이렉트", "transport redirect: error", "3xx 는 실패로 처리"],
                  ["DNS 재바인딩", "공인 도메인 → 사설 IP 응답", "private_address (live 모드)"],
                ].map(([check, example, code]) => (
                  <tr key={check}>
                    <td className="px-4 py-3 font-medium">{check}</td>
                    <td className="mono px-4 py-3 text-muted">{example}</td>
                    <td className="mono px-4 py-3 text-[11px] text-bad">{code}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>

        <Section eyebrow="storage" title="저장소와 배포" description="환경변수 0개로도 100% 동작하고, 자격증명을 넣으면 같은 인터페이스로 Firestore 로 전환됩니다.">
          <div className="grid gap-3 md:grid-cols-2">
            <Panel>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Database className="h-4 w-4 text-accent" /> 인메모리 (기본)
              </div>
              <p className="text-xs leading-relaxed text-muted">
                데모 시드 4개 슬롯이 봉인된 상태로 들어 있습니다. 프로세스가 재시작되면 초기화되며, 서버리스에서는
                인스턴스마다 상태가 다릅니다. 로컬 확인·테스트용입니다.
              </p>
            </Panel>
            <Panel>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Sparkles className="h-4 w-4 text-accent" /> Firestore (준비됨)
              </div>
              <p className="text-xs leading-relaxed text-muted">
                Firebase Spark 무료 한도 내에서 쓰도록 REST 어댑터를 구현했습니다. 서비스 계정 JSON 만 넣으면
                RS256 JWT → OAuth2 액세스 토큰을 서버가 직접 발급·캐시·갱신하므로(외부 SDK 없음) 규칙을{" "}
                <span className="mono">request.auth != null</span> 로 잠글 수 있습니다. Web API 키만 쓰는 모드도
                지원하지만 규칙이 공개일 때만 동작합니다.
              </p>
            </Panel>
          </div>
        </Section>

        <Section
          eyebrow="auth"
          title="관리자 세션 인증"
          description="BYOK_ADMIN_PASSWORD 하나로 대시보드와 보호 API 를 잠급니다. 세션은 서버 저장소가 없는 서명 토큰입니다."
        >
          <div className="grid gap-3 md:grid-cols-3">
            <Panel>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Lock className="h-4 w-4 text-accent" /> 잠금 조건
              </p>
              <p className="text-xs leading-relaxed text-muted">
                <span className="mono">BYOK_ADMIN_PASSWORD</span> 가 비어 있지 않으면 활성화됩니다. 비워 두면 로컬
                데모 모드로 열리고, 대시보드 상단에 &ldquo;인증 미설정&rdquo; 경고가 상시 표시됩니다.
              </p>
            </Panel>
            <Panel>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <KeyRound className="h-4 w-4 text-accent" /> 세션 토큰
              </p>
              <p className="text-xs leading-relaxed text-muted">
                HMAC-SHA256 서명 · 12시간 만료 · <span className="mono">HttpOnly</span> ·{" "}
                <span className="mono">SameSite=Lax</span> · <span className="mono">Secure</span>. 서명 키는{" "}
                <span className="mono">BYOK_SESSION_SECRET</span> → <span className="mono">BYOK_MASTER_KEY</span> →
                비밀번호 유도 순. 비밀번호·서명 비교는 모두 <span className="mono">timingSafeEqual</span>.
              </p>
            </Panel>
            <Panel>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <ShieldCheck className="h-4 w-4 text-accent" /> 가드 범위
              </p>
              <p className="text-xs leading-relaxed text-muted">
                미인증이면 <span className="mono">/api/slots</span> 계열·<span className="mono">/api/v1/proxy</span>·{""}
                <span className="mono">/api/v1/audit</span> 이 401. <span className="mono">/api/health</span> 와{" "}
                <span className="mono">/api/auth/*</span>, 정적 페이지는 공개. 로그인 실패는 5분에 8회로 제한합니다.
              </p>
            </Panel>
          </div>
        </Section>

        <Section eyebrow="api" id="api" title="API 레퍼런스">
          <div className="grid gap-4 lg:grid-cols-[1.1fr_1fr]">
            <div className="overflow-hidden rounded-2xl border border-line bg-panel">
              <table className="w-full text-left text-xs">
                <thead className="bg-panel-2 text-[10px] uppercase tracking-wider text-muted">
                  <tr>
                    <th className="px-4 py-3 font-medium">엔드포인트</th>
                    <th className="px-4 py-3 font-medium">역할</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {[
                    ["GET /api/health", "모드·KEK·저장소·인증·가드 상태"],
                    ["POST /api/auth/login", "비밀번호 확인 → HttpOnly 세션 쿠키"],
                    ["POST /api/auth/logout", "세션 쿠키 만료"],
                    ["GET /api/auth/session", "인증 상태·잠금 여부"],
                    ["GET /api/slots", "슬롯 목록(마스킹)"],
                    ["POST /api/slots", "슬롯 등록(키 봉인)"],
                    ["PATCH /api/slots/:id", "라벨·한도·킬 스위치"],
                    ["DELETE /api/slots/:id", "슬롯·암호문 삭제"],
                    ["DELETE /api/slots/:id/cooldown", "쿨다운 수동 해제"],
                    ["POST /api/v1/proxy", "라우팅 + 폴백 + 감사"],
                    ["GET /api/v1/audit", "감사 체인·무결성"],
                  ].map(([endpoint, role]) => (
                    <tr key={endpoint}>
                      <td className="mono px-4 py-2.5 text-[11px]">{endpoint}</td>
                      <td className="px-4 py-2.5 text-muted">{role}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Panel>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <FileCode2 className="h-4 w-4 text-accent" /> 호출 예
              </p>
              <pre className="mono overflow-x-auto rounded-xl bg-[#0a0f1c] p-3 text-[11px] leading-relaxed text-emerald-300 dark:bg-[#04070e]">
{`curl -X POST /api/v1/proxy \\
  -H "content-type: application/json" \\
  -d '{
    "providerId": "openai",
    "prompt": "hello",
    "simulate": { "failures": [429] }
  }'`}
              </pre>
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                응답의 <span className="mono">trace</span> 에 시도한 슬롯, 상태, 쿨다운 시각이 남습니다. 키 원문과
                요청 본문은 응답·로그에 포함되지 않습니다.
              </p>
            </Panel>
          </div>
        </Section>

        <Section eyebrow="boundaries" title="무엇이 되어 있고, 무엇이 아닌가" description="과장하지 않기 위해 경계를 명시합니다.">
          <div className="grid gap-3 md:grid-cols-2">
            <Panel>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-accent">
                <ShieldCheck className="h-4 w-4" /> 지금 되는 것
              </p>
              <ul className="space-y-1.5 text-xs leading-relaxed text-muted">
                <li>· 봉투 암호화·복호화, 변조 감지, 마스킹, 중복 키 감지</li>
                <li>· 개인 우선·잔여 비율 정렬·풀 가중 추첨 라우팅</li>
                <li>· 429/5xx/키오류 쿨다운과 자동 폴백, 수동 해제</li>
                <li>· 분당·일일 캡, 요청당 시도 상한</li>
                <li>· 공식 호스트/경로 화이트리스트, 사설 IP·리다이렉트 차단</li>
                <li>· 관리자 세션 잠금(HMAC 서명 쿠키)과 로그인 시도 제한</li>
                <li>· Firestore REST 영속화(서비스 계정 토큰 자동 갱신)</li>
                <li>· 킬 스위치, 감사 해시 체인, Vitest 132개 검증</li>
              </ul>
            </Panel>
            <Panel>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-warn">
                <Boxes className="h-4 w-4" /> 아직 아닌 것 (2단계)
              </p>
              <ul className="space-y-1.5 text-xs leading-relaxed text-muted">
                <li>· PQC TLS: 구현하지 않았습니다(런타임·표준 지원 확인 후)</li>
                <li>· 세션 강제 폐기·기기별 토큰(현재는 만료까지 유효한 무상태 토큰)</li>
                <li>· Firestore 실프로젝트 CRUD 검증(배포 단계에서 확인)</li>
                <li>· 스트리밍(SSE) 패스스루·토큰 단위 과금 동기화</li>
                <li>· 다중 인스턴스 원자적 카운터(Firestore 트랜잭션)</li>
                <li>· 팀/조직 단위 권한, 키 로테이션 UI</li>
                <li>· 2층 공유 풀 실운영(약관 검토 후)</li>
              </ul>
            </Panel>
          </div>
          <div className="mt-4 rounded-2xl border border-line bg-panel-2 p-4 text-xs leading-relaxed text-muted">
            <span className="font-semibold text-ink">운영 전 체크:</span> 인메모리 저장소는 서버리스에서 인스턴스마다
            분리됩니다. 실제 사용자 트래픽을 받기 전에 Firestore(또는 동등한 영속 저장소)로 전환하고, 마스터 키는
            배포 플랫폼의 서버 전용 환경변수로 넣으세요.{" "}
            <Link className="font-semibold text-accent underline decoration-dotted underline-offset-4" href="/roadmap">
              2단계 로드맵 보기
            </Link>
          </div>
        </Section>
      </div>
    </div>
  );
}
