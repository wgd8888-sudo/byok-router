/**
 * v0.2.14 로컬 런타임 스모크 — 공유 호출 소유자 통계 + Groq 무료 한도 안내.
 *
 * 확인하는 것
 *  1. health 0.2.14, proxyStats.share(컬렉션·쓰기 규칙·호출자 상한), providerLimits(Groq 10 RPM·100 RPD).
 *  2. 공유 호출 1회 → 소유자 테넌트 `proxyShareStatsDaily` 문서(호출 1·호출자 1), 실행자 통계와 분리.
 *  3. 소유자 조회 `shared` 에 보이고, 호출자 자신의 `shared` 는 0, 관리자 전체 뷰는 shared null + 안내.
 *  4. shared 도 30초 캐시·fresh 우회.
 *  5. 비로그인 `/api/v1/proxy/stats` 401.
 *  6. `/console` 청크에 `proxy-share-stats`, 슬롯 폼 청크에 `provider-free-limit`·Groq 한도 문구.
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3128 \
 *     node scripts/smoke-v0214.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3128";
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

function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = Buffer.from("smoketest14").toString("base64url");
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

const ALICE = cookieFor("u_smoke0214a", "smoke0214a@example.com", Date.now() - 6_000);
const BOB = cookieFor("u_smoke0214b", "smoke0214b@example.com", Date.now() - 5_000);
const TODAY = new Date().toISOString().slice(0, 10);

async function adminLogin() {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
  });
  return { status: response.status, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0] };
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

const jsonHeaders = { "content-type": "application/json" };

// 1) health
const health = await call("/api/health");
check(
  "health 200 & version 0.2.14",
  health.status === 200 && health.body?.version === "0.2.14",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
check(
  "health proxyStats.share 안내(컬렉션·호출자 상한·TTL)",
  health.body?.proxyStats?.share?.collection === "proxyShareStatsDaily" &&
    health.body?.proxyStats?.share?.callerCap === 50 &&
    health.body?.proxyStats?.share?.ttlSeconds === 30,
  `collection=${health.body?.proxyStats?.share?.collection} cap=${health.body?.proxyStats?.share?.callerCap}`,
);
const groq = (health.body?.providerLimits ?? []).find((entry) => entry.providerId === "groq");
check(
  "health providerLimits — Groq 10 RPM·100 RPD·2026-12-14",
  Boolean(groq) && groq.headline.includes("10 RPM") && groq.headline.includes("100 RPD") && groq.effectiveFrom === "2026-12-14",
  `headline=${groq?.headline}`,
);
check(
  "health features.proxyStats/providerLimits 문구",
  String(health.body?.features?.proxyStats ?? "").includes("proxyShareStatsDaily") &&
    String(health.body?.features?.providerLimits ?? "").includes("Groq"),
  null,
);

// 2) 비로그인
const anonymous = await call("/api/v1/proxy/stats");
check("비로그인 통계 401", anonymous.status === 401, `status=${anonymous.status}`);

// 3) 소유자 슬롯 + 초대 → 호출자 등록
const slot = await call("/api/slots", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({
    providerId: "openai",
    label: "스모크14 공유 키",
    apiKey: "sk-smoke0214-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
check("소유자 슬롯 등록 201", slot.status === 201, `status=${slot.status}`);

const invite = await call("/api/share/invites", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ label: "스모크14 공유", slotIds: "all", categories: [], perDayCalls: 5, ttlDays: 7 }),
});
const code = invite.body?.code;
check("초대 생성 201", invite.status === 201 && typeof code === "string", `status=${invite.status}`);

const redeem = await call("/api/share/redeem", BOB, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ code }),
});
check("호출자 등록 200", redeem.status === 200, `status=${redeem.status}`);

const emptyOwner = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "호출 전 소유자 shared 빈 상태(읽기 7일)",
  emptyOwner.body?.shared?.totals?.calls === 0 &&
    emptyOwner.body?.shared?.rows?.length === 0 &&
    emptyOwner.body?.shared?.read?.scanned === 7,
  `scanned=${emptyOwner.body?.shared?.read?.scanned}`,
);

// 4) 호출자가 공유 호출 1회
const sharedCall = await call(`/api/v1/share/${code}`, BOB, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ providerId: "openai", prompt: "스모크14 공유 호출" }),
});
check("공유 호출 200", sharedCall.status === 200, `status=${sharedCall.status} ok=${sharedCall.body?.ok}`);

const ownerView = await call("/api/v1/proxy/stats?fresh=1", ALICE);
const ownerRow = (ownerView.body?.shared?.rows ?? [])[0];
check(
  "소유자 shared 에 호출 1·성공 1·호출자 1",
  ownerView.body?.shared?.totals?.calls === 1 &&
    ownerView.body?.shared?.totals?.success === 1 &&
    ownerView.body?.shared?.totals?.callers === 1 &&
    ownerRow?.dayKey === TODAY,
  `dayKey=${ownerRow?.dayKey} calls=${ownerView.body?.shared?.totals?.calls} callers=${ownerView.body?.shared?.totals?.callers}`,
);
check(
  "소유자 실행자 통계(proxyStatsDaily)에는 공유 호출이 없다(이중 집계 없음)",
  ownerView.body?.totals?.calls === 0,
  `owner proxyStats calls=${ownerView.body?.totals?.calls}`,
);

const callerView = await call("/api/v1/proxy/stats?fresh=1", BOB);
check(
  "호출자 자신의 shared 는 0, 실행자 통계에는 1",
  callerView.body?.shared?.totals?.calls === 0 && callerView.body?.totals?.calls === 1,
  `shared=${callerView.body?.shared?.totals?.calls} own=${callerView.body?.totals?.calls}`,
);

check(
  "shared 응답에 uid·이메일·키 원문이 없다",
  !ownerView.text.includes("u_smoke0214") &&
    !ownerView.text.includes("smoke0214a@example.com") &&
    !ownerView.text.includes("sk-smoke0214"),
  null,
);

// 5) 관리자
const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);
const allView = await call("/api/v1/proxy/stats?fresh=1", login.cookie);
check(
  "관리자 전체 뷰는 shared null + 안내",
  allView.status === 200 && allView.body?.shared === null && String(allView.body?.sharedNote ?? "").includes("전체 뷰"),
  `scope=${allView.body?.scope}`,
);
const aliceLabel = ownerView.body?.tenant;
const tenantView = await call(`/api/v1/proxy/stats?owner=${aliceLabel}&fresh=1`, login.cookie);
check(
  "관리자가 테넌트 지정 시 그 테넌트 shared 를 본다",
  tenantView.status === 200 && tenantView.body?.shared?.totals?.calls === 1,
  `tenant=${aliceLabel} calls=${tenantView.body?.shared?.totals?.calls}`,
);

// 6) shared 캐시
const cachedFirst = await call("/api/v1/proxy/stats", ALICE);
const cachedSecond = await call("/api/v1/proxy/stats", ALICE);
check(
  "shared 도 30초 캐시(두 번째 cached)",
  cachedSecond.body?.shared?.read?.cached === true,
  `cached=${cachedSecond.body?.shared?.read?.cached} age=${cachedSecond.body?.shared?.read?.ageMs}ms`,
);
check("통계 조회 200", cachedFirst.status === 200 && cachedSecond.status === 200, null);

// 7) 청크
const chunks = chunksContain([
  "proxy-share-stats",
  "내 키로 들어온 공유 호출",
  "provider-free-limit",
  "2026-12-14부터",
  "10 RPM",
]);
check(
  "콘솔 청크에 공유 통계 패널 문구",
  chunks.has("proxy-share-stats") && chunks.has("내 키로 들어온 공유 호출"),
  `found=${[...chunks].join(",")}`,
);
check(
  "슬롯 폼 청크에 Groq 무료 한도 안내",
  chunks.has("provider-free-limit") && chunks.has("2026-12-14부터"),
  `found=${[...chunks].filter((entry) => entry.includes("RPM") || entry.includes("2026")).join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
