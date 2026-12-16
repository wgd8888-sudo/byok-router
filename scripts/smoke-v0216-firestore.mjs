/**
 * v0.2.16 실 Firestore 확인 — 일별 통계 **보관 정리(prune)** 가 실제 문서를 지우는지.
 *
 * 흐름
 *  1. 실제 프로젝트(byok-router) 서비스 계정으로 `next start` 를 띄운다(서버는 따로 실행).
 *  2. `proxyStatsDaily`·`proxyShareStatsDaily` 의 **현재 문서 날짜**를 먼저 읽어, 보관 기간(30일)이
 *     지난 실제 문서가 있는지 확인한다. 있으면 **실행(삭제)은 건너뛰고** 미리보기만 한다(사용자 데이터 보호).
 *  3. 일회용 테넌트 라벨(`t_deadbeef00xx`)로 시험 문서를 직접 만든다:
 *     - 2026-08-01/02 (보관 기간 밖) → 지워져야 한다
 *     - 오늘 날짜 (보관 기간 안) → 남아야 한다
 *     - 형식이 아닌 ID(`keep_not_stats_…`) → 건드리지 않아야 한다
 *  4. 관리자 세션으로 `POST /api/v1/proxy/stats/prune` — 미리보기(dryRun)로 후보 확인,
 *     실행으로 실제 삭제. 지운 문서는 재조회 404, 남길 문서는 그대로인지 확인.
 *  5. 감사(`stats.prune`)·삭제 건수는 응답으로 확인하고, 시험 문서를 **모두 지운 뒤 404** 를 확인한다.
 *
 * 실행 예:
 *   FIREBASE_SA_FILE=/workspace/downloads/byok-router-firebase-adminsdk-fbsvc-d6565b4fdd.json \
 *   BYOK_ADMIN_PASSWORD=... SMOKE_BASE=http://127.0.0.1:3132 \
 *     node scripts/smoke-v0216-firestore.mjs
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3132";
const SA_FILE = process.env.FIREBASE_SA_FILE ?? "";
const PROJECT = process.env.FIREBASE_PROJECT_ID ?? "byok-router";
const STAMP = Date.now().toString(36);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const b64 = (value) => Buffer.from(value, "utf8").toString("base64url");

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

async function accessToken() {
  const account = JSON.parse(readFileSync(SA_FILE, "utf8"));
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid: account.private_key_id }));
  const claim = b64(
    JSON.stringify({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  const signature = signer.sign(account.private_key).toString("base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claim}.${signature}`,
    }),
  });
  if (!response.ok) throw new Error(`token ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return (await response.json()).access_token;
}

function collectionUrl(collection, token) {
  return `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${collection}?access_token=${token}`;
}

function docUrl(collection, id, token) {
  const path = `projects/${PROJECT}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;
  return `https://firestore.googleapis.com/v1/${path}?access_token=${token}`;
}

/** 정수·문자열·불리언만 쓰는 최소 필드 인코더. */
function encodeFields(data) {
  const fields = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "number" && Number.isInteger(value)) fields[key] = { integerValue: String(value) };
    else if (typeof value === "number") fields[key] = { doubleValue: value };
    else if (typeof value === "boolean") fields[key] = { booleanValue: value };
    else if (value !== null && value !== undefined) fields[key] = { stringValue: String(value) };
  }
  return fields;
}

async function writeDoc(collection, id, data, token) {
  const response = await fetch(docUrl(collection, id, token), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fields: encodeFields(data) }),
  });
  if (!response.ok) throw new Error(`write ${collection}/${id} ${response.status}: ${(await response.text()).slice(0, 200)}`);
}

async function readDoc(collection, id, token) {
  const response = await fetch(docUrl(collection, id, token));
  if (response.status === 404) return { exists: false };
  if (!response.ok) throw new Error(`read ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const document = await response.json();
  const data = {};
  for (const [key, value] of Object.entries(document.fields ?? {})) {
    const raw = value.integerValue ?? value.doubleValue ?? value.stringValue ?? value.booleanValue;
    data[key] = typeof raw === "string" && /^-?\d+$/.test(raw) ? Number(raw) : raw;
  }
  return { exists: true, data };
}

async function deleteDoc(collection, id, token) {
  const response = await fetch(docUrl(collection, id, token), { method: "DELETE" });
  return response.status;
}

/** 컬렉션의 문서 ID·dayKey 목록(정리 전 안전 확인용). */
async function listDocs(collection, token) {
  const response = await fetch(`${collectionUrl(collection, token)}&pageSize=300`);
  if (!response.ok) throw new Error(`list ${collection} ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const payload = await response.json();
  return (payload.documents ?? []).map((document) => {
    const id = (document.name ?? "").split("/").pop() ?? "";
    const day = document.fields?.dayKey?.stringValue ?? (id.match(/_(\d{4}-\d{2}-\d{2})$/)?.[1] ?? null);
    return { id, dayKey: day };
  });
}

function dayKeyBefore(days) {
  const base = new Date();
  base.setUTCDate(base.getUTCDate() - days);
  return base.toISOString().slice(0, 10);
}

async function adminLogin() {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
  });
  return { status: response.status, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0] };
}

const OLD_1 = "2026-08-01";
const OLD_2 = "2026-08-02";
const TODAY = new Date().toISOString().slice(0, 10);
const OLD_TENANT = "t_deadbeef0001";
const SHARE_OLD_TENANT = "t_deadbeef0002";
const KEEP_TENANT = "t_deadbeef0003";
const OLD_ID = `${OLD_TENANT}_${OLD_1}`;
const SHARE_OLD_ID = `${SHARE_OLD_TENANT}_${OLD_2}`;
const KEEP_ID = `${KEEP_TENANT}_${TODAY}`;
const MALFORMED_ID = `keep_not_stats_${STAMP}`;
const jsonHeaders = { "content-type": "application/json" };

const health = await call("/api/health");
check(
  "health 0.2.16 · Firestore 저장소",
  health.status === 200 &&
    health.body?.version === "0.2.16" &&
    health.body?.storage?.kind === "firestore" &&
    health.body?.storage?.credentialMode === "service_account",
  `version=${health.body?.version} storage=${health.body?.storage?.kind}/${health.body?.storage?.credentialMode}`,
);
check(
  "health 보관 정책(30일·7~90·스캔 40·삭제 20)",
  health.body?.proxyStats?.retentionDays === 30 &&
    health.body?.proxyStats?.pruneLimits?.scanCap === 40 &&
    health.body?.proxyStats?.pruneLimits?.deleteCap === 20,
  JSON.stringify(health.body?.proxyStats?.pruneLimits ?? null),
);

const token = await accessToken();
const cutoff = dayKeyBefore(29);

// 1) 안전 확인 — 보관 기간이 지난 **실제** 문서가 있는지 본다.
const beforeStats = await listDocs("proxyStatsDaily", token);
const beforeShare = await listDocs("proxyShareStatsDaily", token);
const expiredReal = [...beforeStats, ...beforeShare].filter((doc) => doc.dayKey && doc.dayKey < cutoff);
check(
  "정리 전 실제 문서 확인 — 보관 기간(30일) 지난 실데이터 없음",
  expiredReal.length === 0,
  `proxyStatsDaily ${beforeStats.length}건 · proxyShareStatsDaily ${beforeShare.length}건 · 만료 ${expiredReal.length}건`,
);

// 2) 시험 문서 4종
await writeDoc("proxyStatsDaily", OLD_ID, { tenant: OLD_TENANT, dayKey: OLD_1, calls: 7, success: 6 }, token);
await writeDoc("proxyShareStatsDaily", SHARE_OLD_ID, { tenant: SHARE_OLD_TENANT, dayKey: OLD_2, calls: 3, callers: 1 }, token);
await writeDoc("proxyStatsDaily", KEEP_ID, { tenant: KEEP_TENANT, dayKey: TODAY, calls: 2, success: 2 }, token);
await writeDoc("proxyStatsDaily", MALFORMED_ID, { note: "통계 문서가 아니다" }, token);
check(
  "시험 문서 4건 생성(만료 2·최근 1·형식 아님 1)",
  (await readDoc("proxyStatsDaily", OLD_ID, token)).exists &&
    (await readDoc("proxyShareStatsDaily", SHARE_OLD_ID, token)).exists &&
    (await readDoc("proxyStatsDaily", KEEP_ID, token)).exists &&
    (await readDoc("proxyStatsDaily", MALFORMED_ID, token)).exists,
  `old=${OLD_ID} share=${SHARE_OLD_ID} keep=${KEEP_ID}`,
);

const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);

// 3) 미리보기 — 후보에는 시험 문서 2건이 들어가고 아무것도 지우지 않는다
const preview = await call("/api/v1/proxy/stats/prune", login.cookie, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ dryRun: true }),
});
check(
  "미리보기 200 · 만료 후보 ≥ 2 · 삭제 0",
  preview.status === 200 &&
    preview.body?.dryRun === true &&
    preview.body?.totals?.candidates >= 2 &&
    preview.body?.totals?.deleted === 0,
  `candidates=${preview.body?.totals?.candidates} deleted=${preview.body?.totals?.deleted}`,
);
check(
  "미리보기는 실제 문서를 지우지 않는다",
  (await readDoc("proxyStatsDaily", OLD_ID, token)).exists &&
    (await readDoc("proxyShareStatsDaily", SHARE_OLD_ID, token)).exists,
  null,
);

// 4) 실행 — 시험 문서 2건이 실제로 사라진다(안전 확인을 통과했을 때만)
if (expiredReal.length === 0) {
  const run = await call("/api/v1/proxy/stats/prune", login.cookie, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  check(
    "실행 200 · 삭제 ≥ 2건",
    run.status === 200 && run.body?.dryRun === false && run.body?.totals?.deleted >= 2,
    `deleted=${run.body?.totals?.deleted} failed=${run.body?.totals?.failed} more=${run.body?.totals?.more}`,
  );
  check(
    "만료 시험 문서 2건 실제 삭제(404)",
    !(await readDoc("proxyStatsDaily", OLD_ID, token)).exists &&
      !(await readDoc("proxyShareStatsDaily", SHARE_OLD_ID, token)).exists,
    `old exists=${(await readDoc("proxyStatsDaily", OLD_ID, token)).exists} share exists=${(await readDoc("proxyShareStatsDaily", SHARE_OLD_ID, token)).exists}`,
  );
  check(
    "보관 기간 안 문서·형식 아닌 문서는 그대로",
    (await readDoc("proxyStatsDaily", KEEP_ID, token)).exists &&
      (await readDoc("proxyStatsDaily", MALFORMED_ID, token)).exists,
    null,
  );
  const failed = (run.body?.collections ?? []).filter((row) => row.error);
  check("컬렉션 오류 없음 · 정렬 dayKey 사용", failed.length === 0 && run.body?.collections?.every((row) => row.order === "dayKey"), JSON.stringify(run.body?.collections ?? null));
} else {
  check("실행은 건너뛰었다(실데이터 보호)", true, `만료 실문서 ${expiredReal.length}건`);
}

// 5) 정리 — 시험 문서를 모두 지우고 404 확인
const cleanup = [
  await deleteDoc("proxyStatsDaily", KEEP_ID, token),
  await deleteDoc("proxyStatsDaily", MALFORMED_ID, token),
  await deleteDoc("proxyStatsDaily", OLD_ID, token),
  await deleteDoc("proxyShareStatsDaily", SHARE_OLD_ID, token),
];
const leftover = [
  await readDoc("proxyStatsDaily", KEEP_ID, token),
  await readDoc("proxyStatsDaily", MALFORMED_ID, token),
  await readDoc("proxyStatsDaily", OLD_ID, token),
  await readDoc("proxyShareStatsDaily", SHARE_OLD_ID, token),
].filter((doc) => doc.exists);
check(
  "시험 문서 정리(삭제 응답 204/200 · 재조회 없음)",
  cleanup.every((status) => status === 200 || status === 204 || status === 404) && leftover.length === 0,
  `status=${cleanup.join(",")} leftover=${leftover.length}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
