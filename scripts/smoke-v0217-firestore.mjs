/**
 * v0.2.17 실 Firestore 확인 — 콘솔 **통계 추이**가 쓰는 일별 데이터가 실제 저장소에서
 * 여러 날짜로 올바르게 읽히는지.
 *
 * 흐름
 *  1. 실제 프로젝트(byok-router) 서비스 계정으로 띄운 `next start` 에 붙는다(서버는 따로 실행).
 *  2. 일회용 테넌트 라벨(`t_…` 12자)로 `proxyStatsDaily` 시험 문서 3건(그제·어제·오늘)을 만든다.
 *     값은 추이 계산에 필요한 필드만(calls/success/failed/blocked/attempts/fallbacks/지연 합계·최대).
 *  3. 관리자 세션 + `owner=<라벨>` 로 `GET /api/v1/proxy/stats` 를 읽어 날짜별 행·비율 입력값을 확인한다.
 *     - days=7 → 3행(그제·어제·오늘), days=1 → 1행(오늘)
 *     - 마지막 두 기록일 비교(호출 6 → 2, 성공률 100% → 50%, 지연 100ms → 300ms)의 입력이 맞는지
 *  4. 시험 문서 3건을 **모두 삭제**하고 재조회 404 · 조회 결과 0행을 확인한다(남기는 문서 없음).
 *
 * 실행 예:
 *   FIREBASE_SA_FILE=/workspace/downloads/byok-router-firebase-adminsdk-fbsvc-d6565b4fdd.json \
 *   BYOK_ADMIN_PASSWORD=... SMOKE_BASE=http://127.0.0.1:3136 \
 *     node scripts/smoke-v0217-firestore.mjs
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3136";
const SA_FILE = process.env.FIREBASE_SA_FILE ?? "";
const PROJECT = process.env.FIREBASE_PROJECT_ID ?? "byok-router";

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

function docUrl(collection, id, token) {
  const path = `projects/${PROJECT}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;
  return `https://firestore.googleapis.com/v1/${path}?access_token=${token}`;
}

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
  return { exists: true, data: await response.json() };
}

async function deleteDoc(collection, id, token) {
  const response = await fetch(docUrl(collection, id, token), { method: "DELETE" });
  return response.status;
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

/** 일회용 테넌트 라벨 — `t_` + 12자 hex(실제 라벨과 충돌하지 않게 시각 기반). */
const STAMP = Date.now().toString(16).slice(-12).padStart(12, "0");
const TENANT = `t_${STAMP}`;
const D2 = dayKeyBefore(2);
const D1 = dayKeyBefore(1);
const D0 = dayKeyBefore(0);
const IDS = [`${TENANT}_${D2}`, `${TENANT}_${D1}`, `${TENANT}_${D0}`];
const OWNER = `/api/v1/proxy/stats?owner=${TENANT}&fresh=1`;

const health = await call("/api/health");
check(
  "health 0.2.17 · Firestore 저장소",
  health.status === 200 &&
    health.body?.version === "0.2.17" &&
    health.body?.storage?.kind === "firestore" &&
    health.body?.storage?.credentialMode === "service_account",
  `version=${health.body?.version} storage=${health.body?.storage?.kind}/${health.body?.storage?.credentialMode}`,
);
check(
  "health proxyStats.trend — 4지표·빈 상태 규칙",
  (health.body?.proxyStats?.trend?.metrics ?? []).length === 4 &&
    String(health.body?.proxyStats?.trend?.emptyState).includes("1일"),
  JSON.stringify(health.body?.proxyStats?.trend?.metrics ?? null),
);

const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);

const token = await accessToken();

// 1) 시험 문서 3건 — 추이 입력 필드만
const now = Date.now();
const rows = [
  { dayKey: D2, calls: 4, success: 2, failed: 2, attempts: 6, fallbacks: 1, latencyMsTotal: 1600, maxLatencyMs: 500 },
  { dayKey: D1, calls: 6, success: 6, failed: 0, attempts: 6, fallbacks: 0, latencyMsTotal: 600, maxLatencyMs: 120 },
  { dayKey: D0, calls: 2, success: 1, failed: 1, attempts: 3, fallbacks: 1, latencyMsTotal: 600, maxLatencyMs: 400 },
];
for (const [index, row] of rows.entries()) {
  await writeDoc(
    "proxyStatsDaily",
    `${TENANT}_${row.dayKey}`,
    {
      tenant: TENANT,
      dayKey: row.dayKey,
      calls: row.calls,
      success: row.success,
      failed: row.failed,
      blocked: 0,
      attempts: row.attempts,
      fallbacks: row.fallbacks,
      latencyMsTotal: row.latencyMsTotal,
      maxLatencyMs: row.maxLatencyMs,
      lastLatencyMs: Math.round(row.latencyMsTotal / row.calls),
      lastCode: index === 0 ? "429" : null,
      lastProvider: "openai",
      updatedAt: now - (2 - index) * 86_400_000,
    },
    token,
  );
}
const stored = await Promise.all(IDS.map((id) => readDoc("proxyStatsDaily", id, token)));
check(
  "시험 문서 3건 실제 생성(그제·어제·오늘)",
  stored.every((doc) => doc.exists),
  `ids=${IDS.join(",")}`,
);

// 2) API 가 날짜별 행을 그대로 준다(추이 입력)
const week = await call(`${OWNER}&days=7`, login.cookie);
const weekRows = week.body?.rows ?? [];
check(
  "관리자 테넌트 조회 days=7 — 3행(오늘·어제·그제) · scope tenant",
  week.status === 200 && week.body?.scope === "tenant" && weekRows.length === 3,
  `scope=${week.body?.scope} rows=${weekRows.length} days=${weekRows.map((row) => row.dayKey).join("|")}`,
);
const byDay = new Map(weekRows.map((row) => [row.dayKey, row]));
check(
  "오늘 행 — 호출 2·성공 1·시도 3·폴백 1·지연 평균 300ms",
  byDay.get(D0)?.calls === 2 &&
    byDay.get(D0)?.success === 1 &&
    byDay.get(D0)?.attempts === 3 &&
    byDay.get(D0)?.fallbacks === 1 &&
    byDay.get(D0)?.latencyMsAvg === 300,
  JSON.stringify(byDay.get(D0) ?? null),
);
check(
  "어제·그제 행도 값이 정확하다(6/6·100ms, 4/2·400ms)",
  byDay.get(D1)?.calls === 6 &&
    byDay.get(D1)?.latencyMsAvg === 100 &&
    byDay.get(D2)?.calls === 4 &&
    byDay.get(D2)?.latencyMsAvg === 400,
  JSON.stringify([byDay.get(D1) ?? null, byDay.get(D2) ?? null]),
);

// 3) 추이의 "마지막 두 기록일" 비교 입력(오늘 vs 어제)
const latest = byDay.get(D0);
const previous = byDay.get(D1);
const callsDelta = (latest?.calls ?? 0) - (previous?.calls ?? 0);
const successDelta =
  Math.round(((100 * (latest?.success ?? 0)) / Math.max(1, latest?.calls ?? 0)) * 10) / 10 -
  Math.round(((100 * (previous?.success ?? 0)) / Math.max(1, previous?.calls ?? 0)) * 10) / 10;
const latencyDelta = (latest?.latencyMsAvg ?? 0) - (previous?.latencyMsAvg ?? 0);
check(
  "전일 대비 입력 — 호출 -4회 · 성공률 -50%p · 지연 +200ms",
  callsDelta === -4 && Math.abs(successDelta + 50) < 0.001 && latencyDelta === 200,
  `calls ${callsDelta} · success ${successDelta}%p · latency ${latencyDelta}ms`,
);

// 4) 기간 창 — days=1 은 오늘 1행(1점), days=3 은 3행
const today = await call(`${OWNER}&days=1`, login.cookie);
check(
  "days=1 조회 — 1행(오늘) = 추이 1점 경로",
  (today.body?.rows ?? []).length === 1 && today.body?.rows?.[0]?.dayKey === D0,
  `rows=${(today.body?.rows ?? []).length}`,
);
const three = await call(`${OWNER}&days=3`, login.cookie);
check(
  "days=3 조회 — 3행(기간 밖 문서 없음)",
  (three.body?.rows ?? []).length === 3 && three.body?.days === 3,
  `rows=${(three.body?.rows ?? []).length} days=${three.body?.days}`,
);
check(
  "통계 응답 Cache-Control no-store 유지",
  String(week.headers.get("cache-control") ?? "").includes("no-store"),
  week.headers.get("cache-control"),
);

// 5) 정리 — 시험 문서 3건 삭제, 재조회 404 · 0행
const deletes = await Promise.all(IDS.map((id) => deleteDoc("proxyStatsDaily", id, token)));
const afterDelete = await Promise.all(IDS.map((id) => readDoc("proxyStatsDaily", id, token)));
const cleared = await call(`${OWNER}&days=7&fresh=1`, login.cookie);
check(
  "시험 문서 3건 삭제 200 · 재조회 404",
  deletes.every((status) => status === 200) && afterDelete.every((doc) => !doc.exists),
  `status=${deletes.join(",")} exists=${afterDelete.map((doc) => doc.exists).join(",")}`,
);
check(
  "삭제 뒤 조회 0행 — 남긴 문서 없음",
  (cleared.body?.rows ?? []).length === 0,
  `rows=${(cleared.body?.rows ?? []).length}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
