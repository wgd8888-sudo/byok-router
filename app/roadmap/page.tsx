import {
  ArrowRight,
  Boxes,
  Check,
  CircleDot,
  GitBranch,
  KeyRound,
  Layers,
  ListChecks,
  Lock,
  Scale,
  Server,
  ShieldCheck,
  Sparkles,
  Waypoints,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { pageMetadata } from "@/src/lib/site";

export const metadata = pageMetadata({
  title: "로드맵 — BYOK Router",
  description: "1단계 코어 MVP 이후: Firestore 영속화, 스트리밍, 키 로테이션, 약관을 지키는 2층 상호 보완 풀.",
  path: "/roadmap",
});

const PHASES = [
  {
    id: "phase-1",
    tag: "PHASE 1",
    title: "코어 MVP — 완료",
    status: "done" as const,
    summary: "키를 안전하게 보관하고, 한도에 따라 라우팅하며, 실패를 격리하는 최소 골격.",
    items: [
      "2단 봉투 암호화(AES-256-GCM, 레코드별 DEK) + 마스킹 + 중복 키 지문",
      "적응형 라우팅: 개인 우선 → 잔여 비율 → 풀 가중치 → 캡",
      "429/5xx/키오류 지수 백오프 쿨다운과 요청 내 폴백",
      "응답 헤더(x-ratelimit-*, retry-after) 기반 잔여 한도·리셋 시각 파싱과 선제 우회",
      "SSRF 가드: 공식 호스트·경로 화이트리스트, 사설 IP·리다이렉트 차단",
      "킬 스위치·쿨다운 해제·슬롯 삭제 API",
      "관리자 세션 잠금(HMAC-SHA256 쿠키) · 로그인 시도 제한 · 데모 모드 경고",
      "Firestore REST 영속화(서비스 계정 토큰 자동 발급·갱신)",
      "감사 해시 체인(본문 미저장), Vitest 182개 · tsc · next build",
      "대시보드 · 아키텍처 · 로드맵 UI",
    ],
  },
  {
    id: "phase-2",
    tag: "PHASE 2",
    title: " 운영 기반 — 예정",
    status: "next" as const,
    summary: "혼자 쓰는 데모에서 실제 사용자 트래픽을 받는 서비스로.",
    items: [
      "Firestore 실프로젝트 연결 검증 + 다중 인스턴스 원자적 카운터(트랜잭션)",
      "키 로테이션 UI: wrappedDek 재봉인, 무중단 교체",
      "스트리밍(SSE) 패스스루와 타임아웃·취소 전파",
      "provider 사용량 API(과금 대시보드) 연동으로 잔여 한도 장기 동기화",
      "요청별 비용·토큰 집계와 대시보드 차트",
      "감사 로그 영속 보관(해시 체인 유지) 및 내보내기",
      "세션 강제 폐기·기기별 토큰, 감사 가능한 관리자 작업",
    ],
  },
  {
    id: "phase-3",
    tag: "PHASE 3",
    title: "2층 상호 보완 풀 — 검토",
    status: "later" as const,
    summary: "서로 동의한 사용자끼리 남는 API 한도를 나눠 쓰는 구조. 약관 검토가 선행 조건.",
    items: [
      "opt-in 한도 기부와 차용(대가성 재판매 아님) 정책 설계",
      "풀 슬롯 가중치·신뢰도·한도 소진 예측",
      "제공자별 약관·레이트리밋 준수 검사와 자동 차단",
      "분쟁·남용 신고, 기여량 원장(감사 가능)",
      "PQC 전송: 런타임 TLS 하이브리드 지원 확인 후 적용",
    ],
  },
];

const PRINCIPLES = [
  {
    icon: <Scale className="h-4 w-4" />,
    title: "계정은 넘기지 않는다",
    body: "구독 계정 자체를 빌리거나 파는 방식은 대부분 provider 약관 위반입니다. 이 제품은 계정이 아니라 각자 발급받은 API 키만 다룹니다.",
  },
  {
    icon: <KeyRound className="h-4 w-4" />,
    title: "본인 키, 본인 책임",
    body: "슬롯에는 사용자가 직접 발급받은 키만 등록합니다. 키 사용량·과금은 해당 provider 계정에 그대로 남습니다.",
  },
  {
    icon: <ListChecks className="h-4 w-4" />,
    title: "약관이 먼저",
    body: "자동화·재시도·풀 공유는 각 provider 의 API 약관과 레이트리밋 범위 안에서만 동작해야 합니다. 충돌하는 기능은 만들지 않습니다.",
  },
  {
    icon: <Lock className="h-4 w-4" />,
    title: "데이터 최소화",
    body: "요청 본문은 저장하지 않고 해시만 남깁니다. 키 원문은 응답·로그·에러 메시지 어디에도 싣지 않습니다.",
  },
];

export default function RoadmapPage() {
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 pt-10">
      <header className="relative overflow-hidden rounded-3xl border border-line bg-panel p-6 md:p-10">
        <div className="grid-backdrop pointer-events-none absolute inset-0" />
        <div className="pointer-events-none absolute -left-16 -bottom-24 h-64 w-64 rounded-full bg-cyan-400/15 blur-3xl" />
        <div className="relative max-w-3xl space-y-4">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent">
            <Waypoints className="h-3.5 w-3.5" /> ROADMAP
          </span>
          <h1 className="text-3xl font-bold leading-tight tracking-tight md:text-4xl">
            1단계는 코어, 2층은 합법 범위에서.
          </h1>
          <p className="text-sm leading-relaxed text-muted">
            지금은 <strong className="text-ink">내 키를 안전하게 관리하고 한도를 낭비 없이 쓰는</strong> 데 집중합니다.
            공유·상호 보완은 약관 검토와 동의 기반 설계가 끝난 뒤에만 단계적으로 붙입니다.
          </p>
          <div className="flex flex-wrap gap-2 text-[11px]">
            <span className="mono rounded-full border border-line bg-panel-2 px-2.5 py-1 text-muted">free tier only</span>
            <span className="mono rounded-full border border-line bg-panel-2 px-2.5 py-1 text-muted">Vercel Hobby</span>
            <span className="mono rounded-full border border-line bg-panel-2 px-2.5 py-1 text-muted">Firebase Spark</span>
            <span className="mono rounded-full border border-line bg-panel-2 px-2.5 py-1 text-muted">no card required</span>
          </div>
        </div>
      </header>

      <section className="mt-12">
        <div className="relative space-y-4 border-l border-line pl-6 md:pl-8">
          {PHASES.map((phase) => (
            <div className="relative" id={phase.id} key={phase.id}>
              <span
                className={`absolute -left-[31px] top-6 grid h-4 w-4 place-items-center rounded-full border-2 md:-left-[39px] ${
                  phase.status === "done"
                    ? "border-accent bg-accent"
                    : phase.status === "next"
                      ? "border-cyan-500 bg-panel"
                      : "border-line bg-panel"
                }`}
              >
                {phase.status === "done" ? <Check className="h-2.5 w-2.5 text-white" /> : null}
              </span>
              <div className="rounded-2xl border border-line bg-panel p-5 md:p-6">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mono text-[10px] font-semibold uppercase tracking-[0.2em] text-accent">
                    {phase.tag}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      phase.status === "done"
                        ? "bg-accent-soft text-accent"
                        : phase.status === "next"
                          ? "bg-cyan-500/10 text-cyan-600 dark:text-cyan-300"
                          : "bg-panel-2 text-muted"
                    }`}
                  >
                    {phase.status === "done" ? "shipped" : phase.status === "next" ? "next" : "research"}
                  </span>
                </div>
                <h2 className="mt-1.5 text-lg font-bold">{phase.title}</h2>
                <p className="mt-1 text-xs leading-relaxed text-muted">{phase.summary}</p>
                <ul className="mt-4 grid gap-2 md:grid-cols-2">
                  {phase.items.map((item) => (
                    <li className="flex items-start gap-2 text-xs leading-relaxed" key={item}>
                      {phase.status === "done" ? (
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : (
                        <CircleDot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
                      )}
                      <span className={phase.status === "done" ? "" : "text-muted"}>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="mt-14">
        <p className="mono text-[11px] uppercase tracking-[0.2em] text-accent">layer 2</p>
        <h2 className="mt-2 text-2xl font-bold tracking-tight">&ldquo;2층&rdquo;은 무엇이고, 무엇이 아닌가</h2>
        <div className="mt-5 grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl border border-line bg-panel p-5">
            <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-accent">
              <Layers className="h-4 w-4" /> 지향하는 것
            </p>
            <p className="text-xs leading-relaxed text-muted">
              각자 자기 키를 등록하고, 남는 API 한도를 <strong className="text-ink">명시적으로 동의한 범위</strong>에서
              서로 보완하는 구조입니다. 예를 들어 한 사람의 월 한도가 일찍 소진되면, 풀에 기부된 여유 한도로 요청이
              이어집니다. 라우터에는 이미 <span className="mono">tier=&quot;pool&quot;</span> 과{" "}
              <span className="mono">weight</span> 인터페이스가 준비되어 있습니다.
            </p>
          </div>
          <div className="rounded-2xl border border-bad/25 bg-bad-soft/40 p-5">
            <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-bad">
              <Boxes className="h-4 w-4" /> 하지는 않는 것
            </p>
            <ul className="space-y-1.5 text-xs leading-relaxed text-muted">
              <li>· 구독 계정·로그인 자체를 공유·판매·대여하지 않습니다.</li>
              <li>· 타인의 키를 동의 없이 등록하거나 수집하지 않습니다.</li>
              <li>· provider 한도를 우회하는 다중 계정 생성 자동화를 하지 않습니다.</li>
              <li>· 유료 접근을 재판매하는 구조를 만들지 않습니다.</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="mt-14">
        <p className="mono text-[11px] uppercase tracking-[0.2em] text-accent">guardrails</p>
        <h2 className="mt-2 text-2xl font-bold tracking-tight">합법·약관 준수 원칙</h2>
        <div className="mt-5 grid gap-3 md:grid-cols-2">
          {PRINCIPLES.map((principle) => (
            <div className="rounded-2xl border border-line bg-panel p-5" key={principle.title}>
              <div className="mb-2 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
                {principle.icon}
              </div>
              <p className="text-sm font-semibold">{principle.title}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted">{principle.body}</p>
            </div>
          ))}
        </div>
        <div className="mt-4 rounded-2xl border border-warn/30 bg-warn-soft p-4 text-xs leading-relaxed text-warn">
          <span className="font-semibold">정직 고지:</span> 2층 풀은 아직 구현되지 않았습니다. 실제 도입 전에 각
          provider(OpenAI·Anthropic·Google·Groq·OpenRouter·Kakao)의 API 약관, 재판매·공유 조항, 레이트리밋 정책을
          개별 검토해야 하며, 검토 결과에 따라 설계가 바뀌거나 폐기될 수 있습니다.
        </div>
      </section>

      <section className="mt-14">
        <p className="mono text-[11px] uppercase tracking-[0.2em] text-accent">security note</p>
        <h2 className="mt-2 text-2xl font-bold tracking-tight">PQC TLS는 아직 아닙니다</h2>
        <div className="mt-4 grid gap-3 lg:grid-cols-[1.4fr_1fr]">
          <div className="rounded-2xl border border-line bg-panel p-5 text-xs leading-relaxed text-muted">
            <p>
              전송 구간 보호는 현재 <strong className="text-ink">플랫폼이 제공하는 TLS 1.3</strong> 에 의존합니다. 애플리케이션
              코드가 양자내성 암호를 직접 구현하지 않습니다. TLS 1.3 의 하이브리드 키 교환(X25519 + ML-KEM)은 브라우저·CDN
              지원이 확산되는 단계라, 2단계에서 Vercel 엣지와 클라이언트 지원 현황을 확인한 뒤 적용 여부를 결정합니다.
            </p>
            <p className="mt-2">
              저장 데이터는 별개로 이미 <span className="mono">AES-256-GCM</span> 봉투 암호화를 적용했고, 마스터 키는
              서버 전용 환경변수로만 둡니다.
            </p>
          </div>
          <div className="rounded-2xl border border-line bg-panel-2 p-5">
            <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <ShieldCheck className="h-4 w-4 text-accent" /> 비용 원칙
            </p>
            <ul className="space-y-1.5 text-xs leading-relaxed text-muted">
              <li>· 인프라는 무료 티어만 사용합니다(카드 등록 필요 서비스 제외).</li>
              <li>· provider 호출 비용은 각자 자기 키·계정에 청구됩니다.</li>
              <li>· 데모 모드는 외부 호출이 없어 과금이 0원입니다.</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="mt-14 rounded-3xl border border-line bg-panel p-6 md:p-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-bold">
              <GitBranch className="h-5 w-5 text-accent" /> 다음 단계
            </h2>
            <p className="mt-1 text-xs text-muted">1단계 코드는 저장소에 푸시되어 있습니다. 이어서 할 일:</p>
          </div>
          <Link
            className="inline-flex items-center gap-2 rounded-xl border border-line bg-panel-2 px-3 py-2 text-xs font-medium text-muted transition hover:text-ink"
            href="/architecture"
          >
            구현 구조 보기 <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        <ol className="mt-5 grid gap-2 md:grid-cols-2">
          {[
            { icon: <Server className="h-3.5 w-3.5" />, text: "Vercel Hobby 프로젝트 연결 + 환경변수 설정" },
            { icon: <Sparkles className="h-3.5 w-3.5" />, text: "Firebase 프로젝트 생성 → Firestore 어댑터 실연결" },
            { icon: <KeyRound className="h-3.5 w-3.5" />, text: "BYOK_MASTER_KEY 발급·보관, 세션 인증 추가" },
            { icon: <Check className="h-3.5 w-3.5" />, text: "실제 키 1개로 라이브 모드 스모크 테스트" },
            { icon: <Layers className="h-3.5 w-3.5" />, text: "스트리밍·사용량 동기화 설계" },
            { icon: <Scale className="h-3.5 w-3.5" />, text: "2층 풀 약관 검토(구현 전 필수)" },
          ].map((step, index) => (
            <li className="flex items-start gap-2.5 rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-xs" key={step.text}>
              <span className="mono grid h-5 w-5 shrink-0 place-items-center rounded-md bg-panel text-[10px] text-muted">
                {index + 1}
              </span>
              <span className="mt-0.5 text-muted">{step.icon}</span>
              <span>{step.text}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
