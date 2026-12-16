/**
 * v0.2.16 로컬 런타임 스모크 — 일별 통계 **보관/정리(prune)** + 콘솔 기간 전환·비율 배지.
 *
 * 확인하는 것
 *  1. health 0.2.16, `proxyStats.maxDays 30`·`retentionDays 30`·`retentionRange 7~90`·
 *     `pruneApi`·`pruneLimits(스캔 40·삭제 20)`, 공유 통계 `maxDays 30`.
 *  2. 비로그인 `GET /api/v1/proxy/stats` 401 · `POST /api/v1/proxy/stats/prune` 401.
 *  3. 회원은 `days=1/7/14/30` 전환·`isAdmin:false`·30일 조회 시 읽은 문서 30건, prune 은 403.
 *  4. 프록시 호출 1회 → 오늘 문서 기록, `rates`(성공률 100·폴백률 0).
 *  5. 관리자 dryRun 미리보기는 아무것도 지우지 않고(`deleted 0`) 최근 문서가 그대로 남는다.
 *  6. 관리자 실행도 보관 기간(30일) 안 문서는 지우지 않는다(안전) — 호출 1건 유지.
 *  7. 보관 기간 클램프(1→7, 999→90), 잘못된 JSON 본문 400, `Cache-Control: no-store` 유지.
 *  8. `/console` 청크에 `proxy-stats-days`·`proxy-stats-rates`·"성공률"·"폴백률"·
 *     `proxy-stats-prune`·"일별 통계 정리".
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3131 \
 *     node scripts/smoke-v0216.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3131";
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
  const nonce = b64("smoke0216");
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

function dayKeyBefore(days) {
  const base = new Date();
  base.setUTCDate(base.getUTCDate() - days);
  return base.toISOString().slice(0, 10);
}

const ALICE = cookieFor("u_smoke0216a", "smoke0216a@example.com");
const TODAY = new Date().toISOString().slice(0, 10);
const jsonHeaders = { "content-type": "application/json" };
const PRUNE = "/api/v1/proxy/stats/prune";

async function adminLogin() {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: jsonHeaders,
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

// 1) health
const health = await call("/api/health");
check(
  "health 200 & version 0.2.16",
  health.status === 200 && health.body?.version === "0.2.16",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
const stats = health.body?.proxyStats;
check(
  "health proxyStats — maxDays 30 · retentionDays 30 · 범위 7~90",
  stats?.maxDays === 30 &&
    stats?.retentionDays === 30 &&
    stats?.retentionRange?.minDays === 7 &&
    stats?.retentionRange?.maxDays === 90,
  JSON.stringify({ maxDays: stats?.maxDays, retentionDays: stats?.retentionDays, range: stats?.retentionRange }),
);
check(
  "health proxyStats.pruneApi — 관리자 전용·미리보기 안내",
  typeof stats?.pruneApi === "string" &&
    stats.pruneApi.includes("/api/v1/proxy/stats/prune") &&
    stats.pruneApi.includes("admin only") &&
    stats.pruneApi.includes("dryRun"),
  stats?.pruneApi,
);
check(
  "health proxyStats.pruneLimits — 스캔 40·삭제 20·대상 2컬렉션",
  stats?.pruneLimits?.scanCap === 40 &&
    stats?.pruneLimits?.deleteCap === 20 &&
    (stats?.pruneLimits?.collections ?? []).includes("proxyStatsDaily") &&
    (stats?.pruneLimits?.collections ?? []).includes("proxyShareStatsDaily"),
  JSON.stringify(stats?.pruneLimits ?? null),
);
check(
  "health proxyStats.share.maxDays 30 (공유 통계도 30일 조회)",
  stats?.share?.maxDays === 30,
  `share.maxDays=${stats?.share?.maxDays}`,
);

// 2) 비로그인
const anonymousStats = await call("/api/v1/proxy/stats");
check("비로그인 통계 401", anonymousStats.status === 401, `status=${anonymousStats.status}`);
const anonymousPrune = await call(PRUNE, null, { method: "POST", headers: jsonHeaders, body: "{}" });
check("비로그인 정리 401", anonymousPrune.status === 401, `status=${anonymousPrune.status}`);

// 3) 회원 뷰 — 기간 전환·isAdmin·보관 메타
const memberWide = await call("/api/v1/proxy/stats?days=30&fresh=1", ALICE);
check(
  "회원 30일 조회 — scope self · 읽은 문서 30건 · isAdmin false",
  memberWide.status === 200 &&
    memberWide.body?.scope === "self" &&
    memberWide.body?.read?.scanned === 30 &&
    memberWide.body?.isAdmin === false,
  `scope=${memberWide.body?.scope} scanned=${memberWide.body?.read?.scanned} isAdmin=${memberWide.body?.isAdmin}`,
);
check(
  "기간 선택지 [1,7,14,30] · 보관 정책(30일) 안내",
  JSON.stringify(memberWide.body?.daysOptions) === JSON.stringify([1, 7, 14, 30]) &&
    memberWide.body?.retention?.days === 30 &&
    memberWide.body?.retention?.minDays === 7 &&
    memberWide.body?.retention?.maxDays === 90 &&
    memberWide.body?.retention?.pruneApi === PRUNE,
  JSON.stringify({ daysOptions: memberWide.body?.daysOptions, retention: memberWide.body?.retention }),
);
const memberPrune = await call(PRUNE, ALICE, { method: "POST", headers: jsonHeaders, body: JSON.stringify({}) });
check(
  "회원 정리 시도 403 (관리자 전용)",
  memberPrune.status === 403 && memberPrune.body?.error?.code === "forbidden_admin",
  `status=${memberPrune.status} code=${memberPrune.body?.error?.code}`,
);

// 4) 프록시 호출 1회 → 오늘 문서
const slot = await call("/api/slots", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({
    providerId: "openai",
    label: "스모크16",
    apiKey: "sk-smoke0216-1234567890abcdef",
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
  "오늘(1일) 조회 — 오늘 문서 호출 1·성공 1 · 읽은 문서 1건",
  todayRow?.dayKey === TODAY && todayRow?.calls === 1 && todayRow?.success === 1 && todayView.body?.read?.scanned === 1,
  `row=${JSON.stringify(todayRow ?? null)} scanned=${todayView.body?.read?.scanned}`,
);
check(
  "요약 비율 배지 — 성공률 100 · 폴백률 0",
  todayView.body?.rates?.successRate === 100 && todayView.body?.rates?.fallbackRate === 0,
  JSON.stringify(todayView.body?.rates ?? null),
);

// 5) 관리자 로그인 → 미리보기(dryRun)
const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);
const adminView = await call("/api/v1/proxy/stats?fresh=1", login.cookie);
check(
  "관리자 뷰 isAdmin true · scope all",
  adminView.status === 200 && adminView.body?.isAdmin === true && adminView.body?.scope === "all",
  `isAdmin=${adminView.body?.isAdmin} scope=${adminView.body?.scope}`,
);

const preview = await call(PRUNE, login.cookie, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ dryRun: true }),
});
check(
  "관리자 미리보기 200 · dryRun · 삭제 0",
  preview.status === 200 && preview.body?.dryRun === true && preview.body?.totals?.deleted === 0,
  `status=${preview.status} dryRun=${preview.body?.dryRun} deleted=${preview.body?.totals?.deleted}`,
);
check(
  "미리보기 기준일 — 30일 보관(오늘-29일) · 상한 안내",
  preview.body?.retention?.days === 30 &&
    preview.body?.retention?.cutoffDayKey === dayKeyBefore(29) &&
    preview.body?.limits?.scanCap === 40 &&
    preview.body?.limits?.deleteCap === 20,
  JSON.stringify({ retention: preview.body?.retention, limits: preview.body?.limits }),
);
check(
  "미리보기는 지우지 않는다(오늘 문서 유지)",
  (await call("/api/v1/proxy/stats?days=1&fresh=1", ALICE)).body?.rows?.[0]?.calls === 1,
  null,
);
check(
  "정리 응답 Cache-Control no-store",
  String(preview.headers.get("cache-control") ?? "").includes("no-store"),
  preview.headers.get("cache-control"),
);

// 6) 관리자 실행 — 보관 기간 안 문서는 지우지 않는다
const run = await call(PRUNE, login.cookie, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({}),
});
check(
  "관리자 실행 200 · 보관 기간 안 문서는 삭제 0",
  run.status === 200 && run.body?.dryRun === false && run.body?.totals?.deleted === 0,
  `status=${run.status} deleted=${run.body?.totals?.deleted} candidates=${run.body?.totals?.candidates}`,
);
const afterPrune = await call("/api/v1/proxy/stats?days=1", ALICE);
check(
  "정리 뒤에도 오늘 문서 그대로(호출 1) · 캐시는 비워짐",
  afterPrune.body?.rows?.[0]?.calls === 1 && afterPrune.body?.read?.cached === false,
  `calls=${afterPrune.body?.rows?.[0]?.calls} cached=${afterPrune.body?.read?.cached}`,
);

// 7) 보관 기간 클램프·본문 오류
const narrow = await call(PRUNE, login.cookie, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ dryRun: true, retentionDays: 1 }),
});
check(
  "retentionDays 1 → 7일로 클램프(기준일 오늘-6)",
  narrow.body?.retention?.days === 7 && narrow.body?.retention?.cutoffDayKey === dayKeyBefore(6),
  JSON.stringify(narrow.body?.retention ?? null),
);
const wide = await call(PRUNE, login.cookie, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ dryRun: true, retentionDays: 999 }),
});
check("retentionDays 999 → 90일로 클램프", wide.body?.retention?.days === 90, JSON.stringify(wide.body?.retention ?? null));
const broken = await call(PRUNE, login.cookie, { method: "POST", headers: jsonHeaders, body: "{oops" });
check("잘못된 JSON 본문 400", broken.status === 400 && broken.body?.error?.code === "invalid_json", `status=${broken.status}`);
const emptyBody = await fetch(`${BASE}${PRUNE}`, { method: "POST", headers: { cookie: login.cookie } });
check("본문 없는 호출도 200(기본값 실행)", emptyBody.status === 200, `status=${emptyBody.status}`);

// 8) 콘솔 청크
const chunks = chunksContain([
  "proxy-stats-days",
  "proxy-stats-rates",
  "성공률",
  "폴백률",
  "proxy-stats-prune",
  "proxy-stats-prune-preview",
  "일별 통계 정리",
]);
check(
  "콘솔 청크에 기간 전환·비율 배지·정리 버튼",
  chunks.has("proxy-stats-days") &&
    chunks.has("proxy-stats-rates") &&
    chunks.has("성공률") &&
    chunks.has("폴백률") &&
    chunks.has("proxy-stats-prune") &&
    chunks.has("proxy-stats-prune-preview") &&
    chunks.has("일별 통계 정리"),
  `found=${[...chunks].join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
