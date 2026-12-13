/**
 * v0.2.13 로컬 런타임 스모크 — 프록시 호출 일별 요약(proxyStatsDaily).
 *
 * 확인하는 것
 *  1. health 가 0.2.13 과 proxyStats 안내(버퍼 8건/60초·시간 240회·읽기 상한·7일)를 준다.
 *  2. 비로그인 `/api/v1/proxy/stats` 는 401.
 *  3. 회원: 빈 상태 → 프록시 호출 1회 → 오늘 문서에 호출 1·성공 1, 지연 평균 > 0, 키 원문 없음.
 *  4. 가드에서 막힌 호출은 차단 1로 센다.
 *  5. 회원은 남의 테넌트 통계를 볼 수 없다(403). 관리자는 전 테넌트 요약(scope all)을 본다.
 *  6. 30초 캐시(cached) 와 ?fresh=1 우회.
 *  7. `/console` 빌드 청크에 "오늘의 프록시 요약"·`proxy-stats` 가 들어 있다.
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3123 \
 *     node scripts/smoke-v0213.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3123";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function b64(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

/** 회원 세션 쿠키를 직접 서명한다(서버와 같은 형식). */
function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = Buffer.from("smoketest13").toString("base64url");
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

const ALICE = cookieFor("u_smoke0213a", "smoke0213a@example.com", Date.now() - 5_000);
const BOB = cookieFor("u_smoke0213b", "smoke0213b@example.com", Date.now() - 4_000);
const TODAY = new Date().toISOString().slice(0, 10);

async function adminLogin() {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
  });
  return { status: response.status, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0] };
}

/** 빌드 산출물 청크에서 문구를 찾는다(클라이언트 컴포넌트 텍스트는 HTML 이 아니라 JS 에 있다). */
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

// 1) health
const health = await call("/api/health");
check(
  "health 200 & version 0.2.13",
  health.status === 200 && health.body?.version === "0.2.13",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
check(
  "health proxyStats 안내(컬렉션·버퍼 8건/60초·시간 240회·7일·읽기 상한)",
  health.body?.proxyStats?.collection === "proxyStatsDaily" &&
    health.body?.proxyStats?.flush?.eventsPerFlush === 8 &&
    health.body?.proxyStats?.flush?.intervalSeconds === 60 &&
    health.body?.proxyStats?.flush?.maxWritesPerHour === 240 &&
    health.body?.proxyStats?.maxDays === 7 &&
    health.body?.proxyStats?.readCap === 60 &&
    health.body?.proxyStats?.api === "/api/v1/proxy/stats?days=7",
  `api=${health.body?.proxyStats?.api}`,
);
check(
  "health features.proxyStats 문구",
  typeof health.body?.features?.proxyStats === "string" &&
    health.body.features.proxyStats.includes("proxyStatsDaily"),
  null,
);

// 2) 비로그인 401
const anonymous = await call("/api/v1/proxy/stats");
check("비로그인 통계 401", anonymous.status === 401, `status=${anonymous.status}`);

// 3) 회원 빈 상태
const empty = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "회원 빈 상태(scope self·호출 0·읽기 7일)",
  empty.status === 200 &&
    empty.body?.scope === "self" &&
    empty.body?.totals?.calls === 0 &&
    empty.body?.rows?.length === 0 &&
    empty.body?.read?.scanned === 7,
  `scope=${empty.body?.scope} scanned=${empty.body?.read?.scanned}`,
);

// 4) 슬롯 등록 → 프록시 호출 → 오늘 요약
const slot = await call("/api/slots", ALICE, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    providerId: "openai",
    label: "스모크 13 키",
    apiKey: "sk-smoke0213-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
check("회원 슬롯 등록 201", slot.status === 201, `status=${slot.status}`);

const proxied = await call("/api/v1/proxy", ALICE, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ providerId: "openai", prompt: "스모크 13" }),
});
check("프록시 호출 200", proxied.status === 200, `status=${proxied.status} ok=${proxied.body?.ok}`);

await new Promise((resolve) => setTimeout(resolve, 200));
const after = await call("/api/v1/proxy/stats?fresh=1", ALICE);
const row = (after.body?.rows ?? [])[0];
check(
  "호출 1회가 오늘 날짜 요약에 남는다(호출 1·성공 1)",
  after.status === 200 && after.body?.totals?.calls === 1 && row?.dayKey === TODAY && row?.success === 1,
  `dayKey=${row?.dayKey} calls=${row?.calls} latencyAvg=${row?.latencyMsAvg}ms`,
);
check(
  "요약에 키 원문·uid·이메일이 없다",
  !after.text.includes("sk-smoke0213") &&
    !after.text.includes("u_smoke0213a") &&
    !after.text.includes("smoke0213a@example.com"),
  null,
);
check(
  "요약 응답이 flush 규칙을 알린다",
  after.body?.flush?.eventsPerFlush === 8 && after.body?.flush?.intervalSeconds === 60,
  `note=${(after.body?.note ?? "").slice(0, 24)}…`,
);

// 5) 차단 호출도 센다 — 단, 이 인스턴스는 버퍼에 모은 뒤 8건이 차면 쓴다(호출마다 쓰지 않는다).
const blocked = await call("/api/v1/proxy", ALICE, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ providerId: "openai", path: "/../secret" }),
});
const buffered = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "막힌 호출은 즉시 쓰지 않고 버퍼에 모는다(호출마다 쓰지 않음)",
  blocked.status === 400 && buffered.body?.totals?.calls === 1,
  `status=${blocked.status} calls=${buffered.body?.totals?.calls}`,
);

// 8건이 모이면 한 번에 쓴다.
for (let index = 0; index < 7; index += 1) {
  await call("/api/v1/proxy", ALICE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "openai", prompt: `스모크 13 버퍼 ${index}` }),
  });
}
await new Promise((resolve) => setTimeout(resolve, 200));
const afterBlocked = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "8건이 모이면 한 번에 쓴다(호출 9·차단 1)",
  afterBlocked.body?.totals?.calls === 9 && afterBlocked.body?.totals?.blocked === 1,
  `calls=${afterBlocked.body?.totals?.calls} blocked=${afterBlocked.body?.totals?.blocked}`,
);

// 6) 격리 + 관리자
const forbidden = await call(`/api/v1/proxy/stats?owner=t_000000000000`, ALICE);
check("회원은 남의 테넌트 통계 403", forbidden.status === 403, `status=${forbidden.status}`);

const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);

const allView = await call("/api/v1/proxy/stats?fresh=1", login.cookie);
const tenants = allView.body?.tenants ?? [];
check(
  "관리자 전 테넌트 요약(scope all·테넌트 1곳 이상)",
  allView.status === 200 && allView.body?.scope === "all" && tenants.length >= 1 && allView.body?.rows?.length >= 1,
  `tenants=${tenants.map((tenant) => `${tenant.tenant}:${tenant.calls}`).join(",")}`,
);

const mine = await call("/api/v1/proxy/stats?owner=me&fresh=1", login.cookie);
check("관리자 owner=me 는 본인 테넌트만", mine.body?.scope === "self", `scope=${mine.body?.scope}`);

// 7) 30초 캐시
const cached = await call("/api/v1/proxy/stats", ALICE);
const cachedAgain = await call("/api/v1/proxy/stats", ALICE);
check(
  "30초 캐시(두 번째는 cached, fresh 는 우회)",
  cachedAgain.body?.read?.cached === true && afterBlocked.body?.read?.cached === false,
  `cached=${cachedAgain.body?.read?.cached} age=${cachedAgain.body?.read?.ageMs}ms`,
);
check("같은 세션 쿠키 200", cached.status === 200 && cachedAgain.status === 200, null);

// 8) 콘솔 청크
const chunks = chunksContain(["오늘의 프록시 요약", "proxy-stats-tenant-table", "proxy-stats-day-table"]);
check(
  "콘솔 청크에 프록시 요약 패널 문구",
  chunks.has("오늘의 프록시 요약") && chunks.has("proxy-stats-day-table"),
  `found=${[...chunks].join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
