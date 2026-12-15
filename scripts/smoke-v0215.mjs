/**
 * v0.2.15 로컬 런타임 스모크 — 공유 호출 소유자 통계 **버퍼링** + 관리자 전체 뷰.
 *
 * 확인하는 것
 *  1. health 0.2.15, proxyStats.share.flush(8건/60초/240회/버킷 8/이벤트 400)·allView(읽기 상한 60).
 *  2. 첫 공유 호출은 바로 문서에 쓰고, 두 번째부터는 버퍼에 모은다(호출 후 문서 호출 수 그대로).
 *  3. 버퍼가 8건 차면 1쓰기로 합계가 한 번에 반영된다.
 *  4. 관리자 전체 뷰는 소유 테넌트별 표(scope all·tenants), 회원은 본인 테넌트만(scope tenant).
 *  5. shared 30초 캐시·fresh 우회, 비로그인 401.
 *  6. `/console` 청크에 `proxy-share-tenant-table`·"소유 테넌트별".
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3130 \
 *     node scripts/smoke-v0215.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3130";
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
  const nonce = Buffer.from("smoketest15").toString("base64url");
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

const ALICE = cookieFor("u_smoke0215a", "smoke0215a@example.com", Date.now() - 6_000);
const BOB = cookieFor("u_smoke0215b", "smoke0215b@example.com", Date.now() - 5_000);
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
  "health 200 & version 0.2.15",
  health.status === 200 && health.body?.version === "0.2.15",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
const share = health.body?.proxyStats?.share;
check(
  "health proxyStats.share.flush — 8건/60초/240회/버킷 8/이벤트 400",
  share?.flush?.eventsPerFlush === 8 &&
    share?.flush?.intervalSeconds === 60 &&
    share?.flush?.maxWritesPerHour === 240 &&
    share?.flush?.maxBuckets === 8 &&
    share?.flush?.maxPendingEvents === 400,
  JSON.stringify(share?.flush ?? null),
);
check(
  "health proxyStats.share.allView — 읽기 상한 60·30초 캐시",
  share?.allView?.readCap === 60 && share?.allView?.ttlSeconds === 30 && share?.allView?.truncated === true,
  JSON.stringify(share?.allView ?? null),
);
check(
  "health features.proxyStats 에 버퍼링·전체 뷰 문구",
  String(health.body?.features?.proxyStats ?? "").includes("same buffering rules") &&
    String(health.body?.features?.proxyStats ?? "").includes("summarises per owner tenant"),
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
    label: "스모크15 공유 키",
    apiKey: "sk-smoke0215-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
check("소유자 슬롯 등록 201", slot.status === 201, `status=${slot.status}`);

const invite = await call("/api/share/invites", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ label: "스모크15 공유", slotIds: "all", categories: [], perDayCalls: 30, ttlDays: 7 }),
});
const code = invite.body?.code;
check("초대 생성 201", invite.status === 201 && typeof code === "string", `status=${invite.status}`);

const redeem = await call("/api/share/redeem", BOB, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ code }),
});
check("호출자 등록 200", redeem.status === 200, `status=${redeem.status}`);

async function shareCall() {
  return call(`/api/v1/share/${code}`, BOB, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ providerId: "openai", prompt: "스모크15 공유 호출" }),
  });
}

// 4) 첫 호출 → 즉시 쓰기
const first = await shareCall();
check("공유 호출 1회 200", first.status === 200, `status=${first.status}`);

const afterFirst = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "첫 호출은 바로 기록(호출 1·호출자 1)",
  afterFirst.body?.shared?.totals?.calls === 1 && afterFirst.body?.shared?.totals?.callers === 1,
  `calls=${afterFirst.body?.shared?.totals?.calls} callers=${afterFirst.body?.shared?.totals?.callers}`,
);

// 5) 두 번째 호출은 버퍼에만 모인다(응답 뒤 문서는 그대로)
const second = await shareCall();
check("공유 호출 2회 200", second.status === 200, `status=${second.status}`);
const afterSecond = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "두 번째 호출은 버퍼에 모인다(문서 호출 수 1 그대로 = Firestore 쓰기 없음)",
  afterSecond.body?.shared?.totals?.calls === 1,
  `calls=${afterSecond.body?.shared?.totals?.calls}`,
);

// 6) 버퍼가 8건 차면 1쓰기로 합계 반영(이미 1건 버퍼 → 7번 더)
for (let index = 0; index < 7; index += 1) await shareCall();
const afterFlush = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "버퍼 8건이 차면 1쓰기로 9건이 한 번에 반영",
  afterFlush.body?.shared?.totals?.calls === 9 && afterFlush.body?.shared?.totals?.success === 9,
  `calls=${afterFlush.body?.shared?.totals?.calls} success=${afterFlush.body?.shared?.totals?.success}`,
);
const ownerRow = (afterFlush.body?.shared?.rows ?? [])[0];
check(
  "소유자 행 날짜·호출자 수",
  ownerRow?.dayKey === TODAY && ownerRow?.callers === 1,
  `dayKey=${ownerRow?.dayKey} callers=${ownerRow?.callers}`,
);
check(
  "소유자 실행자 통계(proxyStatsDaily)에는 공유 호출이 없다(이중 집계 없음)",
  afterFlush.body?.totals?.calls === 0,
  `owner proxyStats calls=${afterFlush.body?.totals?.calls}`,
);
check(
  "shared 응답에 uid·이메일·키 원문이 없다",
  !afterFlush.text.includes("u_smoke0215") &&
    !afterFlush.text.includes("smoke0215a@example.com") &&
    !afterFlush.text.includes("sk-smoke0215"),
  null,
);

// 7) 관리자 전체 뷰 = 소유 테넌트별 표
const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);
const allView = await call("/api/v1/proxy/stats?fresh=1", login.cookie);
const tenantRow = (allView.body?.shared?.tenants ?? [])[0];
check(
  "관리자 전체 뷰 shared.scope=all·소유 테넌트별 호출 9",
  allView.body?.shared?.scope === "all" &&
    allView.body?.shared?.totals?.calls === 9 &&
    tenantRow?.calls === 9 &&
    tenantRow?.callers === 1,
  `scope=${allView.body?.shared?.scope} tenants=${JSON.stringify((allView.body?.shared?.tenants ?? []).map((entry) => [entry.tenant, entry.calls]))}`,
);
check(
  "전체 뷰 read 메타(읽은 문서 수·상한·truncated)",
  allView.body?.shared?.read?.readCap === 60 &&
    allView.body?.shared?.read?.truncated === false &&
    allView.body?.shared?.read?.scanned >= 1,
  JSON.stringify(allView.body?.shared?.read ?? null),
);

const aliceLabel = afterFirst.body?.tenant;
const memberView = await call("/api/v1/proxy/stats?owner=all&fresh=1", ALICE);
check(
  "회원이 owner=all 을 보내도 본인 테넌트(scope tenant)만",
  memberView.body?.shared?.scope === "tenant" && memberView.body?.tenant === aliceLabel,
  `scope=${memberView.body?.shared?.scope} tenant=${memberView.body?.tenant}`,
);

// 8) shared 캐시
const cachedFirst = await call("/api/v1/proxy/stats", login.cookie);
const cachedSecond = await call("/api/v1/proxy/stats", login.cookie);
check(
  "관리자 shared 전체 뷰도 30초 캐시(두 번째 cached)",
  cachedSecond.body?.shared?.read?.cached === true,
  `cached=${cachedSecond.body?.shared?.read?.cached} age=${cachedSecond.body?.shared?.read?.ageMs}ms`,
);
check("통계 조회 200", cachedFirst.status === 200 && cachedSecond.status === 200, null);

// 9) 청크
const chunks = chunksContain(["proxy-share-tenant-table", "소유 테넌트별", "proxy-share-stats", "내 키로 들어온 공유 호출"]);
check(
  "콘솔 청크에 전체 뷰 테이블·공유 통계 문구",
  chunks.has("proxy-share-tenant-table") &&
    chunks.has("소유 테넌트별") &&
    chunks.has("proxy-share-stats") &&
    chunks.has("내 키로 들어온 공유 호출"),
  `found=${[...chunks].join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
