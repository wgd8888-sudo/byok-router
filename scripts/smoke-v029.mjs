/**
 * v0.2.9 로컬 런타임 스모크: 회원 쿠키를 직접 서명해 전체 로그아웃 → IDP 결과 기록 → 세션/대시보드 표시를 확인한다.
 * 실행: node scripts/smoke-v029.mjs (next start 가 3113 에서 떠 있는 상태)
 */
import { createHmac } from "node:crypto";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3113";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";

function b64(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = Buffer.from("smoketest1").toString("base64url");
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

const health = await json("/api/health");
check("health 200 & version 0.2.9", health.status === 200 && health.body?.version === "0.2.9", `version=${health.body?.version} mode=${health.body?.mode}`);
check("health features.sessions 에 lastLogoutAll/idpVersion", (health.body?.features?.sessions ?? "").includes("lastLogoutAll") && (health.body?.features?.sessions ?? "").includes("idpVersion"));

// 폐기 전 세션
const oldCookie = cookieFor("smokeuser1", "smokeuser1@example.com", Date.now() - 60_000);
const before = await json("/api/auth/session", oldCookie);
check("폐기 전 세션: lastLogoutAll null", before.status === 200 && before.body?.authenticated === true && before.body?.lastLogoutAll === null, `lastLogoutAll=${JSON.stringify(before.body?.lastLogoutAll)}`);

// 전체 로그아웃 — IDP 자격증명 없음(not_configured) → 라우터 폐기 + 결과 기록
const logoutResponse = await fetch(`${BASE}/api/auth/logout-all`, { method: "POST", headers: { cookie: oldCookie } });
const logout = await logoutResponse.json();
check(
  "logout-all 200 · sessionsRevoked · idpReason not_configured · idpRecorded",
  logoutResponse.status === 200 && logout.sessionsRevoked === true && logout.idpRevoked === false && logout.idpReason === "not_configured" && logout.idpRecorded === true,
  `status=${logoutResponse.status} idpReason=${logout.idpReason} idpRecorded=${logout.idpRecorded} revokedBefore=${logout.revokedBefore}`,
);

// 폐기된 쿠키는 401(session_revoked)
const stale = await json("/api/slots", oldCookie);
check("폐기된 쿠키 /api/slots 401 session_revoked", stale.status === 401 && stale.body?.error?.code === "session_revoked", `status=${stale.status}`);

// 새 세션에서 lastLogoutAll 확인
const freshCookie = cookieFor("smokeuser1", "smokeuser1@example.com", Date.now() + 1_000);
const after = await json("/api/auth/session", freshCookie);
const last = after.body?.lastLogoutAll;
check(
  "새 세션: lastLogoutAll 에 시각·IDP 결과",
  after.status === 200 && last && last.version === 1 && last.idpRecorded === true && last.idpRevoked === false && last.idpReason === "not_configured" && typeof last.revokedAt === "string",
  `lastLogoutAll=${JSON.stringify(last)}`,
);
check("lastLogoutAll 에 uid/이메일 없음", !JSON.stringify(last ?? {}).includes("smokeuser") && !JSON.stringify(last ?? {}).includes("@example.com"));

// 대시보드 표시
const dashboardResponse = await fetch(`${BASE}/dashboard`, { headers: { cookie: freshCookie } });
const dashboardHtml = await dashboardResponse.text();
check("dashboard 200", dashboardResponse.status === 200, `status=${dashboardResponse.status}`);
const chunkPaths = [...new Set(dashboardHtml.match(/\/_next\/static\/chunks\/[A-Za-z0-9._-]+\.js/g) ?? [])];
let bundleHit = dashboardHtml.includes("마지막 전체 로그아웃");
for (const path of chunkPaths) {
  const chunk = await fetch(`${BASE}${path}`);
  const text = await chunk.text();
  if (text.includes("마지막 전체 로그아웃") && text.includes("라우터 세션만 종료")) {
    bundleHit = true;
    console.log(`  dashboard chunk: ${path}`);
    break;
  }
}
check("dashboard(서버 HTML 또는 배포 청크)에 마지막 전체 로그아웃 문구", bundleHit, `${chunkPaths.length} chunks`);

// 관리자 세션은 lastLogoutAll null
const loginResponse = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
});
const login = await loginResponse.json();
const adminCookie = (loginResponse.headers.get("set-cookie") ?? "").split(";")[0];
const adminSession = await json("/api/auth/session", adminCookie);
check("관리자 세션: kind admin · lastLogoutAll null", adminSession.body?.kind === "admin" && adminSession.body?.lastLogoutAll === null, `kind=${adminSession.body?.kind} lastLogoutAll=${JSON.stringify(adminSession.body?.lastLogoutAll)} login=${login.authenticated}`);

// 비로그인
const anon = await json("/api/auth/session");
check("비로그인: lastLogoutAll null", anon.body?.lastLogoutAll === null && anon.body?.authenticated === false);

const failed = results.filter((row) => !row.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
