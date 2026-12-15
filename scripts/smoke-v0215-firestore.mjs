/**
 * v0.2.15 실 Firestore 확인 — 공유 호출 소유자 통계 **버퍼링**과 관리자 전체 뷰.
 *
 * 흐름
 *  1. 실제 프로젝트(byok-router) 서비스 계정으로 `next start` 를 띄운다.
 *  2. 일회용 소유자·호출자 회원으로 슬롯·초대·등록.
 *  3. 공유 호출 1회 → `proxyShareStatsDaily/{owner}_{day}` 즉시 생성(calls 1).
 *  4. 공유 호출 2회째 → 버퍼에만 모여 실문서 calls 가 **그대로 1**(Firestore 쓰기 없음).
 *  5. 8건이 차면 1쓰기로 9건 반영 → 실문서 calls 9·callers 1·maxLatencyMs 단조.
 *  6. 관리자 전체 뷰(`owner=all`)가 실컬렉션을 읽어 소유 테넌트별 표를 준다.
 *  7. 테스트 문서(통계·초대·등록·사용량)와 일회용 슬롯을 모두 지우고 404 확인.
 *
 * 실행 예:
 *   FIREBASE_SA_FILE=/workspace/downloads/byok-router-firebase-adminsdk-fbsvc-d6565b4fdd.json \
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3131 \
 *     node scripts/smoke-v0215-firestore.mjs
 */
import { createHash, createHmac, createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3131";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";
const SA_FILE = process.env.FIREBASE_SA_FILE ?? "";
const PROJECT = process.env.FIREBASE_PROJECT_ID ?? "byok-router";
const STAMP = Date.now().toString(36);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const b64 = (value) => Buffer.from(value, "utf8").toString("base64url");

function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = b64("smoke0215fs");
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
  return { status: response.status, body, text };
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

async function readDoc(collection, id, token) {
  const response = await fetch(docUrl(collection, id, token));
  if (response.status === 404) return { exists: false, data: null };
  if (!response.ok) throw new Error(`read ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const document = await response.json();
  const data = {};
  for (const [key, value] of Object.entries(document.fields ?? {})) {
    if (Array.isArray(value.arrayValue?.values)) {
      data[key] = value.arrayValue.values.map((entry) => entry.stringValue ?? null);
      continue;
    }
    const raw =
      value.integerValue ??
      value.doubleValue ??
      value.stringValue ??
      (value.booleanValue === undefined ? undefined : value.booleanValue);
    data[key] = raw === undefined ? null : typeof raw === "string" && /^-?\d+$/.test(raw) ? Number(raw) : raw;
  }
  return { exists: true, data, updateTime: document.updateTime };
}

async function deleteDoc(collection, id, token) {
  const response = await fetch(docUrl(collection, id, token), { method: "DELETE" });
  return response.status;
}

async function adminLogin() {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
  });
  return { status: response.status, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0] };
}

const OWNER_UID = `u_smoke0215fs_owner_${STAMP}`;
const CALLER_UID = `u_smoke0215fs_caller_${STAMP}`;
const OWNER = cookieFor(OWNER_UID, `${OWNER_UID}@byok-router.test`, Date.now() - 6_000);
const CALLER = cookieFor(CALLER_UID, `${CALLER_UID}@byok-router.test`, Date.now() - 5_000);
const tenant = (uid) => `t_${createHash("sha256").update(`byok-audit-tenant-v1:u_${uid}`).digest("hex").slice(0, 12)}`;
const OWNER_TENANT = tenant(OWNER_UID);
const CALLER_TENANT = tenant(CALLER_UID);
const DAY = new Date().toISOString().slice(0, 10);
const SHARE_DOC = `${OWNER_TENANT}_${DAY}`;
const CALLER_STATS_DOC = `${CALLER_TENANT}_${DAY}`;
const jsonHeaders = { "content-type": "application/json" };

const health = await call("/api/health");
check(
  "health 0.2.15 · Firestore 저장소",
  health.status === 200 &&
    health.body?.version === "0.2.15" &&
    health.body?.storage?.kind === "firestore" &&
    health.body?.storage?.credentialMode === "service_account",
  `version=${health.body?.version} storage=${health.body?.storage?.kind}/${health.body?.storage?.credentialMode}`,
);

const token = await accessToken();

const slot = await call("/api/slots", OWNER, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({
    providerId: "openai",
    label: "실 FS 공유 스모크15 키",
    apiKey: "sk-smoke0215fs-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
const slotId = slot.body?.slot?.id;
check("일회용 소유자 슬롯 201", slot.status === 201, `status=${slot.status}`);

const invite = await call("/api/share/invites", OWNER, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ label: "실 FS 공유15", slotIds: "all", categories: [], perDayCalls: 30, ttlDays: 7 }),
});
const code = invite.body?.code;
const inviteId = invite.body?.invite?.id;
check("일회용 초대 201", invite.status === 201 && Boolean(code) && Boolean(inviteId), `id=${inviteId}`);

const redeemed = await call("/api/share/redeem", CALLER, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ code }),
});
check("호출자 등록 200", redeemed.status === 200, `status=${redeemed.status}`);

async function shareCall() {
  return call(`/api/v1/share/${code}`, CALLER, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ providerId: "openai", prompt: "실 FS 공유 호출15" }),
  });
}

const first = await shareCall();
check("공유 호출 1회 200", first.status === 200 && first.body?.ok === true, `status=${first.status}`);

const afterFirst = await readDoc("proxyShareStatsDaily", SHARE_DOC, token);
check(
  "첫 호출은 실문서에 바로 쓴다(calls 1·callers 1)",
  afterFirst.exists && afterFirst.data?.calls === 1 && afterFirst.data?.callers === 1,
  `doc=${SHARE_DOC} calls=${afterFirst.data?.calls} callers=${afterFirst.data?.callers}`,
);

const second = await shareCall();
check("공유 호출 2회 200", second.status === 200, `status=${second.status}`);
const afterSecond = await readDoc("proxyShareStatsDaily", SHARE_DOC, token);
check(
  "두 번째 호출은 버퍼에만 모인다(실문서 calls 1 그대로·updateTime 동일)",
  afterSecond.exists &&
    afterSecond.data?.calls === 1 &&
    afterSecond.updateTime === afterFirst.updateTime,
  `calls=${afterSecond.data?.calls} updateTime=${afterSecond.updateTime}`,
);

for (let index = 0; index < 7; index += 1) await shareCall();
const afterFlush = await readDoc("proxyShareStatsDaily", SHARE_DOC, token);
check(
  "8건이 차면 1쓰기로 9건 반영(실문서 calls 9·success 9·callers 1)",
  afterFlush.data?.calls === 9 && afterFlush.data?.success === 9 && afterFlush.data?.callers === 1,
  `calls=${afterFlush.data?.calls} success=${afterFlush.data?.success} callers=${afterFlush.data?.callers}`,
);
check(
  "최대 지연은 실제 값으로 남고 호출자 라벨은 해시뿐",
  typeof afterFlush.data?.maxLatencyMs === "number" &&
    afterFlush.data.maxLatencyMs > 0 &&
    Array.isArray(afterFlush.data?.callerKeys) &&
    afterFlush.data.callerKeys.includes(CALLER_TENANT),
  `maxLatencyMs=${afterFlush.data?.maxLatencyMs} callerKeys=${JSON.stringify(afterFlush.data?.callerKeys)}`,
);
check(
  "문서에 키 원문·uid 원문이 없다",
  JSON.stringify(afterFlush.data).indexOf("sk-smoke0215fs") === -1 &&
    JSON.stringify(afterFlush.data).indexOf(OWNER_UID) === -1 &&
    JSON.stringify(afterFlush.data).indexOf(CALLER_UID) === -1,
  `fields=${Object.keys(afterFlush.data ?? {}).join(",")}`,
);

const callerStats = await readDoc("proxyStatsDaily", CALLER_STATS_DOC, token);
check(
  "호출자 실행자 통계에는 9건이 남는다(다른 컬렉션)",
  callerStats.exists && callerStats.data?.calls === 9,
  `doc=${CALLER_STATS_DOC} calls=${callerStats.data?.calls}`,
);
const ownerStats = await readDoc("proxyStatsDaily", SHARE_DOC, token);
check("소유자 실행자 통계에는 남지 않는다(이중 집계 없음)", ownerStats.exists === false, `exists=${ownerStats.exists}`);

const ownerView = await call("/api/v1/proxy/stats?fresh=1", OWNER);
check(
  "소유자 조회가 실문서를 읽는다(shared 9·호출자 1·scope tenant)",
  ownerView.status === 200 &&
    ownerView.body?.shared?.totals?.calls === 9 &&
    ownerView.body?.shared?.totals?.callers === 1 &&
    ownerView.body?.shared?.scope === "tenant",
  `calls=${ownerView.body?.shared?.totals?.calls} scope=${ownerView.body?.shared?.scope}`,
);

const login = await adminLogin();
check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), null);
const allView = await call("/api/v1/proxy/stats?fresh=1", login.cookie);
const mine = (allView.body?.shared?.tenants ?? []).find((entry) => entry.tenant === OWNER_TENANT);
check(
  "관리자 전체 뷰가 실컬렉션에서 소유 테넌트 표를 만든다",
  allView.status === 200 &&
    allView.body?.shared?.scope === "all" &&
    allView.body?.shared?.read?.readCap === 60 &&
    Boolean(mine) &&
    mine.calls === 9 &&
    mine.callers === 1,
  `tenants=${(allView.body?.shared?.tenants ?? []).length} mineCalls=${mine?.calls} scanned=${allView.body?.shared?.read?.scanned}`,
);

// 정리 — 이번 스모크가 만든 문서를 모두 지운다.
const callerHash = createHash("sha256").update(CALLER_UID, "utf8").digest("hex").slice(0, 12);
const grantId = `${inviteId}_${createHash("sha256").update(CALLER_UID, "utf8").digest("hex").slice(0, 16)}`;
const cleanup = [
  ["proxyShareStatsDaily", SHARE_DOC],
  ["proxyStatsDaily", CALLER_STATS_DOC],
  ["shareUsage", `${inviteId}_${DAY}_${callerHash}`],
  ["shareUsageDaily", `${inviteId}_${DAY}`],
  ["shareGrants", grantId],
  ["shareInvites", inviteId],
];
const deleted = [];
for (const [collection, id] of cleanup) {
  if (!id) continue;
  deleted.push([collection, await deleteDoc(collection, id, token)]);
}
check(
  "테스트 문서 삭제(200 또는 이미 없음 404)",
  deleted.every(([, status]) => status === 200 || status === 404),
  deleted.map(([collection, status]) => `${collection}:${status}`).join(", "),
);
const gone = await readDoc("proxyShareStatsDaily", SHARE_DOC, token);
check("삭제 후 재조회 404(문서 없음)", gone.exists === false, `exists=${gone.exists}`);

if (slotId) {
  const slotDeleted = await call(`/api/slots/${slotId}`, OWNER, { method: "DELETE" });
  check("일회용 슬롯 삭제 200", slotDeleted.status === 200, `status=${slotDeleted.status}`);
}
const slotDoc = slotId ? await readDoc(`users/${OWNER_UID}/slots`, slotId, token) : { exists: false };
check("일회용 슬롯 문서 없음", slotDoc.exists === false, `exists=${slotDoc.exists}`);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
