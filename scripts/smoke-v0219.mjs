/**
 * v0.2.19 로컬 런타임 스모크 — 자동 정리 토큰(백로그 #30).
 *
 * 확인하는 것
 *  1. health 0.2.19 · `proxyStats.pruneAutomation`(configured·envVar·header·minTokenLength·actor·note)
 *     · `features.pruneAutomation` · `pruneApi` 문구.
 *  2. 비로그인 `GET /api/v1/proxy/stats` 401 · 토큰 없는 `POST /api/v1/proxy/stats/prune` 401.
 *  3. 틀린 토큰 401 `invalid_prune_token` (아무것도 지우지 않음).
 *  4. `Authorization: Bearer <BYOK_STATS_PRUNE_TOKEN>` → 200 · `via: "automation"` · no-store · 응답에 토큰 원문 없음.
 *  5. `x-byok-prune-token` 대체 헤더 + dryRun → 200 · `via: "automation"` · 미리보기.
 *  6. 관리자 쿠키 세션 → 200 · `via: "session"`.
 *  7. 회원 조회 응답 `retention.automation.enabled === true` · 토큰 원문 없음 · 회원 prune 403.
 *  8. `/console` 배포 청크에 자동 정리 토큰 안내 문구.
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... BYOK_INSECURE_COOKIES=1 \
 *     BYOK_STATS_PRUNE_TOKEN=smoke-prune-token-0123456789abcdef \
 *     SMOKE_BASE=http://127.0.0.1:3140 node scripts/smoke-v0219.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3140";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const TOKEN = process.env.BYOK_STATS_PRUNE_TOKEN ?? "";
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
  const nonce = b64("smoke0219");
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

const ALICE = cookieFor("u_smoke0219a", "smoke0219a@example.com");
const jsonHeaders = { "content-type": "application/json" };
const PRUNE = "/api/v1/proxy/stats/prune";

// 1) health
const health = await call("/api/health");
check(
  "health 200 & version 0.2.19",
  health.status === 200 && health.body?.version === "0.2.19",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
const auto = health.body?.proxyStats?.pruneAutomation;
check(
  "health proxyStats.pruneAutomation — 설정 감지·헤더·최소 길이·감사 라벨",
  auto?.configured === true &&
    auto?.envVar === "BYOK_STATS_PRUNE_TOKEN" &&
    String(auto?.header).includes("Authorization: Bearer") &&
    String(auto?.header).includes("x-byok-prune-token") &&
    auto?.minTokenLength === 24 &&
    /^t_[a-f0-9]{12}$/.test(String(auto?.actor)) &&
    String(auto?.note).includes("BYOK_STATS_PRUNE_TOKEN"),
  JSON.stringify(auto ?? null),
);
check(
  "health features.pruneAutomation · pruneApi 문구",
  typeof health.body?.features?.pruneAutomation === "string" &&
    health.body.features.pruneAutomation.includes("Authorization: Bearer") &&
    health.body.features.pruneAutomation.includes("constant-time") &&
    String(health.body?.proxyStats?.pruneApi).includes("BYOK_STATS_PRUNE_TOKEN"),
  health.body?.features?.pruneAutomation,
);
check("health 응답에 토큰 원문이 없다", TOKEN.length > 0 && !health.text.includes(TOKEN), null);

// 2) 비로그인 가드(토큰 없음)
const anonymousStats = await call("/api/v1/proxy/stats");
check("비로그인 통계 401", anonymousStats.status === 401, `status=${anonymousStats.status}`);
const anonymousPrune = await call(PRUNE, null, { method: "POST", headers: jsonHeaders, body: "{}" });
check("토큰 없는 비로그인 정리 401", anonymousPrune.status === 401, `status=${anonymousPrune.status}`);

// 3) 틀린 토큰
const wrongToken = await call(PRUNE, null, {
  method: "POST",
  headers: { ...jsonHeaders, authorization: `Bearer ${"w".repeat(TOKEN.length)}` },
  body: "{}",
});
check(
  "틀린 토큰 401 invalid_prune_token",
  wrongToken.status === 401 && wrongToken.body?.error?.code === "invalid_prune_token",
  `status=${wrongToken.status} code=${wrongToken.body?.error?.code}`,
);

// 4) 유효한 Bearer 토큰
const bearer = await call(PRUNE, null, {
  method: "POST",
  headers: { ...jsonHeaders, authorization: `Bearer ${TOKEN}` },
  body: "{}",
});
check(
  "Bearer 토큰 정리 200 · via automation · no-store · 토큰 미노출",
  bearer.status === 200 &&
    bearer.body?.via === "automation" &&
    bearer.body?.dryRun === false &&
    bearer.body?.retention?.days === 30 &&
    bearer.body?.totals?.deleted === 0 &&
    bearer.body?.totals?.available === true &&
    String(bearer.headers.get("cache-control") ?? "").includes("no-store") &&
    !bearer.text.includes(TOKEN),
  `status=${bearer.status} via=${bearer.body?.via} deleted=${bearer.body?.totals?.deleted} msg=${bearer.body?.message}`,
);
check(
  "토큰 실행도 같은 상한·대상 컬렉션을 쓴다(scanCap 40 · deleteCap 20 · 2개 컬렉션)",
  bearer.body?.limits?.scanCap === 40 &&
    bearer.body?.limits?.deleteCap === 20 &&
    (bearer.body?.collections ?? []).map((row) => row.collection).join(",") ===
      "proxyStatsDaily,proxyShareStatsDaily",
  JSON.stringify({ limits: bearer.body?.limits, collections: (bearer.body?.collections ?? []).map((r) => r.collection) }),
);

// 5) 대체 헤더 + dryRun 미리보기
const headerPreview = await call(PRUNE, null, {
  method: "POST",
  headers: { ...jsonHeaders, "x-byok-prune-token": TOKEN },
  body: JSON.stringify({ dryRun: true, retentionDays: 1 }),
});
check(
  "x-byok-prune-token + dryRun → 미리보기 · 보관 기간 7일 클램프",
  headerPreview.status === 200 &&
    headerPreview.body?.via === "automation" &&
    headerPreview.body?.dryRun === true &&
    headerPreview.body?.retention?.days === 7 &&
    String(headerPreview.body?.message).includes("미리보기"),
  `status=${headerPreview.status} days=${headerPreview.body?.retention?.days} msg=${headerPreview.body?.message}`,
);

// 6) 관리자 세션 경로는 그대로
const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
});
const adminCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
check("관리자 로그인 200", login.status === 200 && adminCookie.startsWith("byok_admin_session="), null);
const adminPrune = await call(PRUNE, adminCookie, { method: "POST", headers: jsonHeaders, body: "{}" });
check(
  "관리자 쿠키 정리 200 · via session",
  adminPrune.status === 200 && adminPrune.body?.via === "session",
  `status=${adminPrune.status} via=${adminPrune.body?.via}`,
);

// 7) 회원 조회 — 자동 정리 토큰 설정 여부만 보이고 토큰 값은 없다
const memberStats = await call("/api/v1/proxy/stats?days=7&fresh=1", ALICE);
check(
  "회원 통계 200 · retention.automation.enabled true · 헤더·환경변수 이름만",
  memberStats.status === 200 &&
    memberStats.body?.retention?.automation?.enabled === true &&
    memberStats.body?.retention?.automation?.envVar === "BYOK_STATS_PRUNE_TOKEN" &&
    memberStats.body?.retention?.automation?.header === "x-byok-prune-token" &&
    memberStats.body?.retention?.automation?.minTokenLength === 24 &&
    !memberStats.text.includes(TOKEN),
  JSON.stringify(memberStats.body?.retention?.automation ?? null),
);
const memberPrune = await call(PRUNE, ALICE, { method: "POST", headers: jsonHeaders, body: "{}" });
check("회원 토큰 없는 정리 403", memberPrune.status === 403, `status=${memberPrune.status}`);

// 8) 콘솔 청크 문구
const needles = [
  "proxy-stats-prune-automation",
  "자동 정리 토큰 설정됨",
  "자동 정리 토큰 미설정",
  "자동 토큰",
  "Authorization: Bearer",
  "BYOK_STATS_PRUNE_TOKEN",
];
const chunks = chunksContain(needles);
check(
  "콘솔 청크에 자동 정리 토큰 안내 문구",
  needles.every((needle) => chunks.has(needle)),
  `found=${chunks.size}/${needles.length} missing=${needles.filter((needle) => !chunks.has(needle)).join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
