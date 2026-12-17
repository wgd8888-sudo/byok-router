/**
 * v0.2.17 로컬 런타임 스모크 — 콘솔 통계 **추이 시각화**(스파크라인·전일 대비 증감).
 *
 * 확인하는 것
 *  1. health 0.2.17 · `proxyStats.trend`(지표 4종·SVG·전일 대비 규칙·빈 상태) · `features.trend`.
 *  2. 비로그인 `GET /api/v1/proxy/stats` 401 · `POST /api/v1/proxy/stats/prune` 401.
 *  3. 회원 조회 응답의 `rows[]` 에 추이가 쓰는 값이 모두 있다(calls·success·attempts·fallbacks·latencyMsAvg)
 *     — 추이는 API 를 더 읽지 않고 이 값만으로 그린다.
 *  4. 프록시 호출 1회 → 오늘 행 1건(추이 1점 = 점 하나 + "비교할 이전 기록 없음" 경로).
 *  5. `days=1` 조회는 1점, `days=7` 조회는 기간 창을 그대로 준다(화면이 빈 날짜를 채운다).
 *  6. 관리자 로그인 `isAdmin:true`.
 *  7. `/console` 배포 청크에 `proxy-stats-trend`·`proxy-share-trend`·"추이"·"전일 대비"·"스파크라인"·
 *     "비교할 이전 기록 없음".
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3134 \
 *     node scripts/smoke-v0217.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3134";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const b64 = (value) => Buffer.from(value, "utf8").toString("base64url");

function cookieFor(uid, email) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor((Date.now() - 5_000) / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = b64("smoke0217");
  const payload = `byokuser1.${b64(uid)}.${b64(email)}.${iat}.${exp}.${nonce}`;
  const sig = createHmac("sha256", key).update(payload).digest("base64url");
  return `byok_user_session=${encodeURIComponent(`${payload}.${sig}`)}`;
}

async function call(path, cookie, init = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) },
    redirect: "manual",
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text, headers: response.headers };
}

function chunksContain(needles) {
  const dir = join(process.cwd(), ".next", "static", "chunks");
  const found = new Set();
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) {
        walk(next);
        continue;
      }
      if (!entry.name.endsWith(".js")) continue;
      const text = readFileSync(next, "utf8");
      for (const needle of needles) if (text.includes(needle)) found.add(needle);
    }
  };
  try {
    walk(dir);
  } catch {
    return new Set();
  }
  return found;
}

const ALICE = cookieFor("u_smoke0217a", "smoke0217a@example.com");
const jsonHeaders = { "content-type": "application/json" };
const TODAY = new Date().toISOString().slice(0, 10);

// 1) health
const health = await call("/api/health");
check(
  "health 200 & version 0.2.17",
  health.status === 200 && health.body?.version === "0.2.17",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
const trend = health.body?.proxyStats?.trend;
check(
  "health proxyStats.trend — 지표 4종·순수 SVG·전일 대비 규칙",
  Array.isArray(trend?.metrics) &&
    ["calls", "successRate", "latencyMsAvg", "fallbackRate"].every((metric) => trend.metrics.includes(metric)) &&
    String(trend?.chart).includes("SVG") &&
    String(trend?.chart).includes("no chart library") &&
    String(trend?.delta).includes("last two recorded days") &&
    String(trend?.source).includes("rows[]"),
  JSON.stringify({ metrics: trend?.metrics, chart: trend?.chart, delta: trend?.delta }),
);
check(
  "health proxyStats.trend — 0일·1일 빈 상태 안내",
  String(trend?.emptyState).includes("빈 상태") && String(trend?.emptyState).includes("1일"),
  trend?.emptyState,
);
check(
  "health features.trend — 클라이언트 계산·추가 읽기 없음",
  typeof health.body?.features?.trend === "string" &&
    health.body.features.trend.includes("inline SVG") &&
    health.body.features.trend.includes("no extra storage reads"),
  health.body?.features?.trend,
);

// 2) 비로그인 가드
const anonymousStats = await call("/api/v1/proxy/stats");
check("비로그인 통계 401", anonymousStats.status === 401, `status=${anonymousStats.status}`);
const anonymousPrune = await call("/api/v1/proxy/stats/prune", null, {
  method: "POST",
  headers: jsonHeaders,
  body: "{}",
});
check("비로그인 정리 401", anonymousPrune.status === 401, `status=${anonymousPrune.status}`);

// 3) 회원 빈 상태 — 추이 입력 필드가 응답에 있는지
const emptyView = await call("/api/v1/proxy/stats?days=7&fresh=1", ALICE);
check(
  "회원 빈 상태 — scope self · rows 0",
  emptyView.status === 200 && emptyView.body?.scope === "self" && (emptyView.body?.rows ?? []).length === 0,
  `scope=${emptyView.body?.scope} rows=${(emptyView.body?.rows ?? []).length}`,
);

// 4) 프록시 호출 1회 → 오늘 행(추이 입력)
const slot = await call("/api/slots", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({
    providerId: "openai",
    label: "스모크17",
    apiKey: "sk-smoke0217-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
check("슬롯 등록 201", slot.status === 201, `status=${slot.status}`);
const proxied = await call("/api/v1/proxy", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ providerId: "openai" }),
});
check("프록시 호출 200", proxied.status === 200, `status=${proxied.status}`);

const todayView = await call("/api/v1/proxy/stats?days=1&fresh=1", ALICE);
const todayRow = (todayView.body?.rows ?? [])[0];
check(
  "추이 입력 필드 — calls·success·attempts·fallbacks·latencyMsAvg",
  todayRow?.dayKey === TODAY &&
    todayRow?.calls === 1 &&
    todayRow?.success === 1 &&
    typeof todayRow?.attempts === "number" &&
    typeof todayRow?.fallbacks === "number" &&
    typeof todayRow?.latencyMsAvg === "number",
  JSON.stringify(todayRow ?? null),
);
check(
  "1일 조회 = 1점(점 하나 + 비교할 이전 기록 없음 경로)",
  (todayView.body?.rows ?? []).length === 1 && todayView.body?.days === 1,
  `rows=${(todayView.body?.rows ?? []).length} days=${todayView.body?.days}`,
);
check(
  "통계 응답 Cache-Control no-store 유지",
  String(todayView.headers.get("cache-control") ?? "").includes("no-store"),
  todayView.headers.get("cache-control"),
);

const weekView = await call("/api/v1/proxy/stats?days=7&fresh=1", ALICE);
check(
  "7일 조회 — 기간 창 7일·오늘 행 1건(나머지 날짜는 화면이 빈 칸으로 채움)",
  weekView.body?.days === 7 && (weekView.body?.rows ?? []).length === 1 && weekView.body?.rows?.[0]?.dayKey === TODAY,
  `days=${weekView.body?.days} rows=${(weekView.body?.rows ?? []).length}`,
);

// 5) 관리자 로그인
const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
});
const adminCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
check("관리자 로그인 200", login.status === 200 && adminCookie.startsWith("byok_admin_session="), null);
const adminView = await call("/api/v1/proxy/stats?fresh=1", adminCookie);
check(
  "관리자 뷰 isAdmin true · scope all",
  adminView.status === 200 && adminView.body?.isAdmin === true && adminView.body?.scope === "all",
  `isAdmin=${adminView.body?.isAdmin} scope=${adminView.body?.scope}`,
);

// 6) 콘솔 청크
const needles = [
  "proxy-stats-trend",
  "proxy-share-trend",
  "최근 ",
  "일 추이",
  "전일 대비",
  "스파크라인",
  "비교할 이전 기록 없음",
  "추이를 그릴 기록이 없습니다",
];
const chunks = chunksContain(needles);
check(
  "콘솔 청크에 추이 카드·스파크라인·전일 대비 문구",
  needles.every((needle) => chunks.has(needle)),
  `found=${[...chunks].join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
