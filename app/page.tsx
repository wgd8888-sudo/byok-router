import {
  ArrowRight,
  Boxes,
  CheckCircle2,
  Database,
  Gauge,
  KeyRound,
  Layers,
  LineChart,
  ShieldCheck,
  Sparkles,
  Users,
} from "lucide-react";
import Link from "next/link";
import { CATEGORY_META, CATEGORY_ORDER, providersByCategory } from "@/src/lib/providers";
import { pageMetadata, SITE_DESCRIPTION, SITE_TITLE } from "@/src/lib/site";
import { jsonLdScriptContent, softwareApplicationJsonLd } from "@/src/lib/structured-data";

export const metadata = pageMetadata({
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  path: "/",
});

const STEPS = [
  {
    step: "1",
    title: "무료로 가입",
    body: "이메일이나 Google 계정으로 10초면 끝. 카드 정보는 받지 않습니다.",
    icon: MailIcon,
  },
  {
    step: "2",
    title: "내 API 키 붙여넣기",
    body: "AI·지도·공공데이터·검색·내 서버까지 5개 묶음 중 고르고 키를 넣으면 바로 봉인됩니다.",
    icon: KeyRound,
  },
  {
    step: "3",
    title: "필요할 때 자동으로 돌려 쓰기",
    body: "한도가 남은 키를 자동으로 고르고, 429·오류가 나면 다음 키로 넘어갑니다.",
    icon: Gauge,
  },
];

function MailIcon(props: { className?: string }) {
  return <Sparkles {...props} />;
}

const FEATURES = [
  {
    icon: ShieldCheck,
    title: "키는 암호문으로만 저장",
    body: "레코드마다 다른 열쇠로 두 겹 암호화(AES-256-GCM). 화면·로그·응답에는 마스킹된 끝 4자리만 보입니다.",
  },
  {
    icon: Layers,
    title: "모든 API 한 곳에서",
    body: "OpenAI·Claude·Gemini, 카카오 지도, 브이월드, 공공데이터포털, 네이버 검색, 내 사내 REST API까지 같은 방식으로.",
  },
  {
    icon: Users,
    title: "팀 공유는 한도와 함께",
    body: "초대 코드에 일일 호출 수·만료일·허용 범주를 묶어 넘기고, 언제든 폐기할 수 있습니다.",
  },
  {
    icon: LineChart,
    title: "합법적 수익화 슬롯",
    body: "내가 만든 API를 크레딧·무료 한도와 함께 공개하고 사용량·예상 수익을 확인합니다. 결제 정보는 받지 않습니다.",
  },
];

export default function LandingPage() {
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 pt-10">
      <script
        dangerouslySetInnerHTML={{ __html: jsonLdScriptContent(softwareApplicationJsonLd()) }}
        type="application/ld+json"
      />
      {/* Hero */}
      <section className="relative overflow-hidden rounded-[28px] border border-line bg-panel">
        <div className="grid-backdrop pointer-events-none absolute inset-0" />
        <div className="pointer-events-none absolute -right-20 -top-24 h-72 w-72 animate-drift rounded-full bg-emerald-400/20 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-28 left-1/3 h-72 w-72 rounded-full bg-cyan-400/10 blur-3xl" />

        <div className="relative grid gap-10 p-7 md:p-12 lg:grid-cols-[1.15fr_0.85fr]">
          <div className="space-y-6">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-3 py-1 text-[11px] font-semibold text-accent">
              <CheckCircle2 className="h-3.5 w-3.5" /> 무료로 시작 · 카드 등록 없음
            </span>
            <h1 className="text-[2rem] font-bold leading-[1.2] tracking-tight md:text-[2.8rem]">
              흩어진 API 키,
              <br />
              <span className="bg-gradient-to-r from-emerald-500 to-cyan-500 bg-clip-text text-transparent">
                한 곳에서 안전하게
              </span>{" "}
              굴리세요.
            </h1>
            <p className="max-w-xl text-sm leading-relaxed text-muted">
              BYOK Router 는 내가 발급받은 API 키를 암호화해 보관하고, 남은 한도에 따라 자동으로 골라 호출합니다.
              한 키가 막히면 다음 키로 넘어가므로, 작업은 끊기지 않습니다.
            </p>
            <div className="flex flex-wrap items-center gap-2.5">
              <Link
                className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-5 py-3 text-sm font-semibold text-white shadow-[0_14px_30px_-16px_rgba(5,150,105,0.9)] transition hover:brightness-110"
                href="/login"
              >
                무료로 시작하기 <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                className="inline-flex items-center gap-2 rounded-xl border border-line bg-panel px-5 py-3 text-sm font-medium text-muted transition hover:text-ink"
                href="/market"
              >
                <Boxes className="h-4 w-4" /> API 마켓 둘러보기
              </Link>
            </div>
            <dl className="flex flex-wrap gap-x-8 gap-y-3 pt-2 text-xs text-muted">
              <div>
                <dt className="text-[10px] uppercase tracking-wider">지원 범주</dt>
                <dd className="text-sm font-semibold text-ink">5개 · 11개 프리셋</dd>
              </div>
              <div>
                <dt className="text-[10px] uppercase tracking-wider">저장 방식</dt>
                <dd className="text-sm font-semibold text-ink">2단 봉투 암호화</dd>
              </div>
              <div>
                <dt className="text-[10px] uppercase tracking-wider">비용</dt>
                <dd className="text-sm font-semibold text-ink">0원 (Hobby · Spark)</dd>
              </div>
            </dl>
          </div>

          {/* 3단계 빠른 시작 */}
          <div className="rounded-2xl border border-line bg-panel-2/80 p-4 backdrop-blur">
            <p className="mb-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
              <Database className="h-3.5 w-3.5" /> 1분 빠른 시작
            </p>
            <ol className="space-y-2.5">
              {STEPS.map((step, index) => (
                <li className="flex gap-3 rounded-xl border border-line bg-panel px-3 py-3" key={step.step}>
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
                    <step.icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">
                      {index + 1}. {step.title}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <p className="mt-3 rounded-lg border border-line bg-panel px-3 py-2 text-[10px] leading-relaxed text-muted">
              이미 계정이 있나요?{" "}
              <Link className="font-semibold text-accent underline decoration-dotted underline-offset-4" href="/login">
                로그인
              </Link>
              {" · "}
              <Link className="font-semibold text-accent underline decoration-dotted underline-offset-4" href="/console">
                관리자 콘솔
              </Link>
            </p>
          </div>
        </div>
      </section>

      {/* 카테고리 */}
      <section className="mt-10">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">어떤 API든 같은 방식으로</h2>
            <p className="mt-1 text-xs text-muted">AI 전용이 아닙니다. 지도·공공데이터·검색·내 서버까지 한 보관함에.</p>
          </div>
          <Link className="inline-flex items-center gap-1.5 text-xs font-semibold text-accent" href="/login">
            내 키 등록하기 <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {CATEGORY_ORDER.map((category) => {
            const providers = providersByCategory(category);
            return (
              <div className="rounded-2xl border border-line bg-panel p-4" key={category}>
                <p className="text-sm font-semibold">{CATEGORY_META[category].label}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{CATEGORY_META[category].hint}</p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {providers.map((provider) => (
                    <span
                      className="mono rounded-md border border-line bg-panel-2 px-2 py-1 text-[10px] text-muted"
                      key={provider.id}
                    >
                      {provider.name}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 원칙 */}
      <section className="mt-10 grid gap-3 md:grid-cols-2">
        {FEATURES.map((feature) => (
          <div className="flex gap-3 rounded-2xl border border-line bg-panel p-5" key={feature.title}>
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
              <feature.icon className="h-5 w-5" />
            </span>
            <div>
              <p className="text-sm font-semibold">{feature.title}</p>
              <p className="mt-1 text-xs leading-relaxed text-muted">{feature.body}</p>
            </div>
          </div>
        ))}
      </section>

      {/* 합법·안전 고지 */}
      <section className="mt-10 rounded-2xl border border-line bg-panel-2/60 p-5 text-[11px] leading-relaxed text-muted">
        <p className="mb-1 font-semibold text-ink">운영 원칙</p>
        <p>
          타인의 로그인 쿠키·세션을 빌리거나, 서비스 약관이 금지한 제3자 유료 키 풀링은 지원하지 않습니다. 공유와 마켓은
          <strong className="text-ink"> 본인이 소유한 키·엔드포인트</strong>를 한도와 함께 여는 기능입니다. 결제 정보는
          수집하지 않으며, 후원·어필리에이트 링크만 연결할 수 있습니다.
        </p>
      </section>
    </div>
  );
}
