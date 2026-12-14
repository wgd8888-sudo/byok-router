/**
 * v0.2.14 실 Firestore 확인 — 공유 호출 소유자 통계(`proxyShareStatsDaily`).
 *
 * 흐름
 *  1. 실제 프로젝트(byok-router) 서비스 계정으로 `next start` 를 띄운다.
 *  2. 일회용 소유자·호출자 회원으로 슬롯·초대·등록·공유 호출 1회.
 *  3. 서비스 계정 토큰으로 `proxyShareStatsDaily/{ownerTenant}_{YYYY-MM-DD}` 를 직접 읽어
 *     calls 1·success 1·callers 1·callerKeys, 키·uid 원문 없음 확인.
 *  4. 호출자 `proxyStatsDaily` 에는 1, 소유자 `proxyStatsDaily` 에는 없음(이중 집계 없음) 확인.
 *  5. 테스트 문서(통계·초대·등록·사용량)와 일회용 슬롯을 모두 지우고 404 확인.
 *
 * 실행 예:
 *   FIREBASE_SA_FILE=/workspace/downloads/byok-router-firebase-adminsdk-fbsvc-d6565b4fdd.json \
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3129 \
 *     node scripts/smoke-v0214-firestore.mjs
 */
import { createHash, createHmac, createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3129";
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
  const nonce = b64("smoke0214fs");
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

const OWNER_UID = `u_smoke0214fs_owner_${STAMP}`;
const CALLER_UID = `u_smoke0214fs_caller_${STAMP}`;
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
  "health 0.2.14 · Firestore 저장소",
  health.status === 200 &&
    health.body?.version === "0.2.14" &&
    health.body?.storage?.kind === "firestore" &&
    health.body?.storage?.credentialMode === "service_account",
  `storage=${health.body?.storage?.kind}/${health.body?.storage?.credentialMode}`,
);

const token = await accessToken();

const slot = await call("/api/slots", OWNER, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({
    providerId: "openai",
    label: "실 FS 공유 스모크 키",
    apiKey: "sk-smoke0214fs-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
const slotId = slot.body?.slot?.id;
check("일회용 소유자 슬롯 201", slot.status === 201, `status=${slot.status}`);

const invite = await call("/api/share/invites", OWNER, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ label: "실 FS 공유", slotIds: "all", categories: [], perDayCalls: 5, ttlDays: 7 }),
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

const shared = await call(`/api/v1/share/${code}`, CALLER, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ providerId: "openai", prompt: "실 FS 공유 호출" }),
});
check("공유 호출 200", shared.status === 200 && shared.body?.ok === true, `status=${shared.status}`);

const ownerDoc = await readDoc("proxyShareStatsDaily", SHARE_DOC, token);
check(
  "실 Firestore 에 소유자×날짜 문서가 생겼다",
  ownerDoc.exists && ownerDoc.data?.tenant === OWNER_TENANT && ownerDoc.data?.dayKey === DAY,
  `doc=${SHARE_DOC}`,
);
check(
  "increment 가 실제로 더해졌다(calls 1·success 1·callers 1)",
  ownerDoc.data?.calls === 1 && ownerDoc.data?.success === 1 && ownerDoc.data?.callers === 1,
  `calls=${ownerDoc.data?.calls} success=${ownerDoc.data?.success} callers=${ownerDoc.data?.callers}`,
);
check(
  "호출자 라벨은 테넌트 해시로만 저장된다",
  Array.isArray(ownerDoc.data?.callerKeys) && ownerDoc.data.callerKeys.includes(CALLER_TENANT),
  `callerKeys=${JSON.stringify(ownerDoc.data?.callerKeys)}`,
);
check(
  "문서에 키 원문·uid 원문이 없다",
  JSON.stringify(ownerDoc.data).indexOf("sk-smoke0214fs") === -1 &&
    JSON.stringify(ownerDoc.data).indexOf(OWNER_UID) === -1 &&
    JSON.stringify(ownerDoc.data).indexOf(CALLER_UID) === -1,
  `fields=${Object.keys(ownerDoc.data ?? {}).join(",")}`,
);

const callerStats = await readDoc("proxyStatsDaily", CALLER_STATS_DOC, token);
check(
  "호출자 실행자 통계에는 1건이 남는다(다른 컬렉션)",
  callerStats.exists && callerStats.data?.calls === 1,
  `doc=${CALLER_STATS_DOC} calls=${callerStats.data?.calls}`,
);
const ownerStats = await readDoc("proxyStatsDaily", SHARE_DOC, token);
check("소유자 실행자 통계에는 남지 않는다(이중 집계 없음)", ownerStats.exists === false, `exists=${ownerStats.exists}`);

const view = await call("/api/v1/proxy/stats?fresh=1", OWNER);
check(
  "API 조회가 같은 실문서를 읽는다(shared 호출 1·호출자 1)",
  view.status === 200 && view.body?.shared?.totals?.calls === 1 && view.body?.shared?.totals?.callers === 1,
  `shared=${view.body?.shared?.totals?.calls} scanned=${view.body?.shared?.read?.scanned}`,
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
