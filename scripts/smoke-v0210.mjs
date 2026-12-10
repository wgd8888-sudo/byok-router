/**
 * v0.2.10 로컬 런타임 스모크.
 *  - 폐기된 쿠키로 /api/auth/session 을 부르면 revoked:true + 마지막 전체 로그아웃 요약(v0.2.10)
 *  - 카운터 자기 점검 /api/health/counters?run=1 (관리자 + 명시 실행 + 간격 제한)
 * 실행: BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... node scripts/smoke-v0210.mjs
 *      (next start 가 SMOKE_BASE 기본값 3114 에서 떠 있는 상태)
 */
import { createHmac } from "node:crypto";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3114";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";

function b64(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = Buffer.from("smokev0210").toString("base64url");
  const payload = `byokuser1.${b64(uid)}.${b64(email)}.${iat}.${exp}.${nonce}`;
  const sig = createHmac("sha256", key).update(payload).digest("base64url");
  return `byok_user_session=${encodeURIComponent(`${payload}.${sig}`)}`;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function json(path, cookie) {
  const response = await fetch(`${BASE}${path}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

// 0) health
const health = await json("/api/health");
check(
  "health 200 & version 0.2.10",
  health.status === 200 && health.body?.version === "0.2.10",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
check(
  "health counters 안내(경로·쓰기·간격)",
  health.body?.counters?.selfCheck === "/api/health/counters?run=1" &&
    health.body?.counters?.maxWritesPerRun === 3 &&
    (health.body?.features?.counters ?? "").includes("/api/health/counters?run=1"),
  `selfCheck=${health.body?.counters?.selfCheck} maxWrites=${health.body?.counters?.maxWritesPerRun}`,
);
check(
  "health features.sessions 에 폐기 쿠키 요약 설명",
  (health.body?.features?.sessions ?? "").includes("revoked cookie"),
);

// 1) 관리자 로그인
const loginResponse = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
});
const adminCookie = (loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
check("관리자 로그인 200", loginResponse.status === 200 && adminCookie.startsWith("byok_admin_session="), `status=${loginResponse.status}`);

// 2) 카운터 자기 점검
const noRun = await json("/api/health/counters", adminCookie);
check(
  "counters: ?run=1 없으면 400 confirmation_required(쓰기 없음)",
  noRun.status === 400 && noRun.body?.error?.code === "confirmation_required",
  `status=${noRun.status} code=${noRun.body?.error?.code}`,
);

const anon = await json("/api/health/counters?run=1");
check("counters: 비로그인 401", anon.status === 401, `status=${anon.status} code=${anon.body?.error?.code}`);

const ran = await json("/api/health/counters?run=1", adminCookie);
const steps = ran.body?.steps ?? [];
check(
  "counters: 관리자 + run=1 → 200 ok·5단계 전부 통과·store memory",
  ran.status === 200 && ran.body?.ok === true && ran.body?.ran === true && steps.length === 5 && steps.every((step) => step.ok),
  `status=${ran.status} store=${ran.body?.store} writes=${ran.body?.writes} steps=${steps.map((s) => `${s.name}:${s.ok}`).join(",")}`,
);

const again = await json("/api/health/counters?run=1", adminCookie);
check(
  "counters: 곧바로 재실행은 cooldown 으로 건너뜀",
  again.status === 200 && again.body?.ran === false && again.body?.reason === "cooldown",
  `status=${again.status} ran=${again.body?.ran} reason=${again.body?.reason} retryAfterMs=${again.body?.retryAfterMs}`,
);

// 3) 회원 세션 → 전체 로그아웃 → 폐기된 쿠키 화면
const oldCookie = cookieFor("smokeuser210", "smokeuser210@example.com", Date.now() - 60_000);
const before = await json("/api/auth/session", oldCookie);
check("폐기 전 회원 세션: authenticated · lastLogoutAll null", before.body?.authenticated === true && before.body?.lastLogoutAll === null);

const logoutResponse = await fetch(`${BASE}/api/auth/logout-all`, { method: "POST", headers: { cookie: oldCookie } });
const logout = await logoutResponse.json();
check("logout-all 200 · sessionsRevoked", logoutResponse.status === 200 && logout.sessionsRevoked === true, `status=${logoutResponse.status} idpRecorded=${logout.idpRecorded}`);

const revoked = await json("/api/auth/session", oldCookie);
const last = revoked.body?.lastLogoutAll;
check(
  "폐기된 쿠키 세션: revoked:true · 주체 없음 · lastLogoutAll 에 시각/횟수",
  revoked.status === 200 &&
    revoked.body?.authenticated === false &&
    revoked.body?.revoked === true &&
    revoked.body?.principal === null &&
    last &&
    last.version === 1 &&
    typeof last.revokedAt === "string" &&
    last.revokedBefore > 0,
  `revoked=${revoked.body?.revoked} lastLogoutAll=${JSON.stringify(last)}`,
);
check(
  "lastLogoutAll 에 uid/이메일 없음",
  !JSON.stringify(last ?? {}).includes("smokeuser210") && !JSON.stringify(last ?? {}).includes("@example.com"),
);

const lastDot = oldCookie.lastIndexOf(".");
const signature = oldCookie.slice(lastDot + 1);
const tampered = `${oldCookie.slice(0, lastDot + 1)}${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
const bad = await json("/api/auth/session", tampered);
check(
  "서명이 깨진 쿠키는 revoked:false · lastLogoutAll null",
  bad.body?.revoked === false && bad.body?.authenticated === false && (bad.body?.lastLogoutAll ?? null) === null,
  `revoked=${bad.body?.revoked} lastLogoutAll=${JSON.stringify(bad.body?.lastLogoutAll)}`,
);

const anonSession = await json("/api/auth/session");
check("비로그인 lastLogoutAll null", (anonSession.body?.lastLogoutAll ?? null) === null && anonSession.body?.revoked === false);

// 4) 폐기된 세션으로 대시보드 → 안내 화면 + 배포 청크에 시각 안내 문구
const dashboardResponse = await fetch(`${BASE}/dashboard`, { headers: { cookie: oldCookie } });
const dashboardHtml = await dashboardResponse.text();
check("폐기 쿠키로 dashboard 200", dashboardResponse.status === 200, `status=${dashboardResponse.status}`);
const chunkPaths = [...new Set(dashboardHtml.match(/\/_next\/static\/chunks\/[A-Za-z0-9._-]+\.js/g) ?? [])];
let bundleHit = dashboardHtml.includes("마지막 전체 로그아웃");
for (const path of chunkPaths) {
  const chunk = await fetch(`${BASE}${path}`);
  const text = await chunk.text();
  if (text.includes("마지막 전체 로그아웃") && text.includes("Firebase 로그인 세션까지 끊김") && text.includes("세션이 종료되었습니다")) {
    bundleHit = true;
    console.log(`  dashboard chunk: ${path}`);
    break;
  }
}
check("dashboard 청크에 세션 종료 + 마지막 전체 로그아웃 문구", bundleHit, `${chunkPaths.length} chunks`);

const failed = results.filter((row) => !row.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
