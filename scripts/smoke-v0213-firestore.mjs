/**
 * v0.2.13 실 Firestore 확인 — 프록시 요약 문서(`proxyStatsDaily`)가 실제로 쌓이는지 본다.
 *
 * 흐름
 *  1. 실제 프로젝트(byok-router, 서울) 서비스 계정으로 `next start` 를 띄운다.
 *  2. 일회용 회원 세션으로 슬롯 1개를 만들고 프록시를 1회 호출한다(첫 이벤트 → 즉시 1쓰기).
 *  3. 서비스 계정 토큰으로 `proxyStatsDaily/{t_…}_{YYYY-MM-DD}` 문서를 직접 읽어 필드를 확인한다
 *     (updateMask + increment 경로가 실제로 더해졌는지 = calls 1, success 1, 키·uid 원문 없음).
 *  4. 8회 더 호출해 두 번째 쓰기를 유도하고, 다시 읽어 calls 가 늘고 maxLatencyMs 가 줄지 않는지 본다.
 *  5. 테스트 문서는 삭제하고 404 를 확인한다(남기지 않는다).
 *
 * 실행 예:
 *   FIREBASE_SA_FILE=/workspace/downloads/byok-router-firebase-adminsdk-fbsvc-d6565b4fdd.json \
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3127 \
 *     node scripts/smoke-v0213-firestore.mjs
 */
import { createHash, createHmac, createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3127";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";
const SA_FILE = process.env.FIREBASE_SA_FILE ?? "";
const PROJECT = process.env.FIREBASE_PROJECT_ID ?? "byok-router";
const UID = `u_smoke0213fs_${Date.now().toString(36)}`;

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
  const nonce = b64("smoke0213fs");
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

/** 서비스 계정 키로 Firestore REST 접근 토큰을 받는다(앱과 같은 방식: JWT → token). */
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

const ALICE_UID = UID;
const ALICE_OWNER = `u_${ALICE_UID}`;
const ALICE = cookieFor(ALICE_UID, `${ALICE_UID}@byok-router.test`, Date.now() - 5_000);
const TENANT = `t_${createHash("sha256").update(`byok-audit-tenant-v1:${ALICE_OWNER}`).digest("hex").slice(0, 12)}`;
const DAY = new Date().toISOString().slice(0, 10);
const DOC_ID = `${TENANT}_${DAY}`;

const health = await call("/api/health");
check(
  "health 0.2.13 · Firestore 저장소",
  health.status === 200 &&
    health.body?.version === "0.2.13" &&
    health.body?.storage?.kind === "firestore" &&
    health.body?.storage?.credentialMode === "service_account",
  `storage=${health.body?.storage?.kind}/${health.body?.storage?.credentialMode}`,
);

const token = await accessToken();

const slot = await call("/api/slots", ALICE, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    providerId: "openai",
    label: "실 파이어스토어 스모크 키",
    apiKey: "sk-smoke0213fs-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
check("일회용 회원 슬롯 등록 201", slot.status === 201, `status=${slot.status}`);
const slotId = slot.body?.slot?.id;

const proxied = await call("/api/v1/proxy", ALICE, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ providerId: "openai", prompt: "실 파이어스토어 스모크" }),
});
check("프록시 호출 200", proxied.status === 200 && proxied.body?.ok === true, `status=${proxied.status}`);

const first = await readDoc("proxyStatsDaily", DOC_ID, token);
check(
  "실 Firestore 에 테넌트×날짜 문서가 생겼다(첫 이벤트 = 즉시 1쓰기)",
  first.exists && first.data?.tenant === TENANT && first.data?.dayKey === DAY,
  `doc=${DOC_ID}`,
);
check(
  "increment 가 실제로 더해졌다(calls 1·success 1·attempts 1)",
  first.data?.calls === 1 && first.data?.success === 1 && first.data?.attempts === 1,
  `calls=${first.data?.calls} success=${first.data?.success} attempts=${first.data?.attempts}`,
);
check(
  "문서에 키 원문·uid 원문이 없다",
  JSON.stringify(first.data).indexOf("sk-smoke0213fs") === -1 &&
    JSON.stringify(first.data).indexOf(ALICE_UID) === -1,
  `fields=${Object.keys(first.data ?? {}).join(",")}`,
);

const maxBefore = first.data?.maxLatencyMs ?? 0;

// 8회 더 호출 → 두 번째 쓰기(8건 버퍼).
for (let index = 0; index < 8; index += 1) {
  await call("/api/v1/proxy", ALICE, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerId: "openai", prompt: `실 파이어스토어 버퍼 ${index}` }),
  });
}
await new Promise((resolve) => setTimeout(resolve, 300));

const second = await readDoc("proxyStatsDaily", DOC_ID, token);
check(
  "두 번째 쓰기가 같은 문서에 더해진다(calls 9·success 9)",
  second.data?.calls === 9 && second.data?.success === 9,
  `calls=${second.data?.calls} success=${second.data?.success} total=${second.data?.latencyMsTotal}`,
);
check(
  "최대 지연은 줄지 않는다(문서 기존 값과 비교)",
  (second.data?.maxLatencyMs ?? 0) >= maxBefore,
  `before=${maxBefore} after=${second.data?.maxLatencyMs}`,
);

const view = await call("/api/v1/proxy/stats?fresh=1", ALICE);
check(
  "API 조회도 같은 실문서를 읽는다(호출 9)",
  view.status === 200 && view.body?.totals?.calls === 9 && view.body?.rows?.[0]?.dayKey === DAY,
  `calls=${view.body?.totals?.calls} scanned=${view.body?.read?.scanned}`,
);

// 정리 — 테스트 문서와 일회용 슬롯을 남기지 않는다.
const deleted = await deleteDoc("proxyStatsDaily", DOC_ID, token);
check("테스트 문서 삭제 200", deleted === 200, `status=${deleted}`);
const gone = await readDoc("proxyStatsDaily", DOC_ID, token);
check("삭제 후 재조회 404(문서 없음)", gone.exists === false, `exists=${gone.exists}`);

if (slotId) {
  const slotDeleted = await call(`/api/slots/${slotId}`, ALICE, { method: "DELETE" });
  check("일회용 슬롯 삭제 200", slotDeleted.status === 200, `status=${slotDeleted.status}`);
}
const slotDoc = slotId ? await readDoc(`users/${ALICE_UID}/slots`, slotId, token) : { exists: false };
check("일회용 슬롯 문서 없음", slotDoc.exists === false, `exists=${slotDoc.exists}`);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
