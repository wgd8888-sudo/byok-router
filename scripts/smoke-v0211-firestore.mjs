/**
 * v0.2.11 실 Firestore 확인 — 보안 감사 이벤트 영속 기록(auditTrail).
 *
 * 왜: auditTrail 은 `atomicIncrement` 로 `increment(total)` + `set(entries/tenant/updatedAt)` 를 한 번에 쓴다.
 * v0.2.9 에서 updateMask 없는 변환이 조용히 무시되는 버그가 있었으므로, 새 문서 형태도 **실제 저장소**에서
 * 값이 실제로 쌓이는지 확인한다.
 *
 * 일회용 회원(uid `smoke0211fs`)으로 슬롯을 만들고 지운 뒤, 테넌트 문서를 REST 로 직접 읽어 확인하고
 * **테스트 문서는 삭제해 남기지 않는다**(슬롯도 API 로 삭제).
 *
 * 실행: FIREBASE_SERVICE_ACCOUNT_JSON_BASE64=... FIREBASE_PROJECT_ID=byok-router \
 *       BYOK_SESSION_SECRET=... node scripts/smoke-v0211-firestore.mjs
 *      (next start 가 SMOKE_BASE 기본값 3116 에서, 같은 Firestore 자격증명으로 떠 있는 상태)
 */
import { createHmac, createSign } from "node:crypto";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3116";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const PROJECT = process.env.FIREBASE_PROJECT_ID ?? "byok-router";
const SA_B64 = process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 ?? "";
const LABEL = "byok-router::session-signing::v1";
const UID = "smoke0211fs";

function b64(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const payload = `byokuser1.${b64(uid)}.${b64(email)}.${iat}.${exp}.${b64("smoke0211fs")}`;
  const sig = createHmac("sha256", key).update(payload).digest("base64url");
  return `byok_user_session=${encodeURIComponent(`${payload}.${sig}`)}`;
}

const account = SA_B64 ? JSON.parse(Buffer.from(SA_B64, "base64").toString("utf8")) : null;

async function accessToken() {
  if (!account) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 가 필요합니다.");
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64(
    JSON.stringify({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(account.private_key, "base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }),
  });
  const data = await response.json();
  if (!data.access_token) throw new Error(`token 실패: ${response.status} ${JSON.stringify(data).slice(0, 200)}`);
  return data.access_token;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function json(path, cookie, init = {}) {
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

const docUrl = (path) =>
  `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${path}`;

const token = await accessToken();
const authed = { authorization: `Bearer ${token}` };

const health = await json("/api/health");
check(
  "health · storage firestore(service_account)",
  health.status === 200 && health.body?.storage?.kind === "firestore" && health.body?.storage?.credentialMode === "service_account",
  `kind=${health.body?.storage?.kind} mode=${health.body?.storage?.credentialMode}`,
);

const cookie = cookieFor(UID, `${UID}@byok-router.test`, Date.now() - 5_000);
const secret = "sk-smoke-0211-firestore-abcdef";
const created = await json("/api/slots", cookie, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ providerId: "openai", label: "실 파이어스토어 확인", apiKey: secret }),
});
const slotId = created.body?.slot?.id;
check("일회용 회원 슬롯 생성 201", created.status === 201 && typeof slotId === "string", `status=${created.status} slot=${slotId}`);

const first = await json("/api/v1/audit?persisted=1", cookie);
const tenant = first.body?.persisted?.tenant ?? "";
check(
  "영속 기록 API: slot.created · total 1 · selfValid",
  first.status === 200 &&
    first.body?.persisted?.available === true &&
    first.body?.persisted?.selfValid === true &&
    first.body?.persisted?.total === 1 &&
    first.body?.persisted?.entries?.[0]?.event === "slot.created",
  `tenant=${tenant} total=${first.body?.persisted?.total}`,
);

const readDoc = async () => {
  const response = await fetch(docUrl(`auditTrail/${encodeURIComponent(tenant)}`), { headers: authed });
  if (response.status === 404) return { status: 404, fields: null };
  const body = await response.json();
  return { status: response.status, fields: body.fields ?? null };
};

const inStore = await readDoc();
const entryCount = inStore.fields?.entries?.arrayValue?.values?.length ?? 0;
const totalField = Number(inStore.fields?.total?.integerValue ?? NaN);
check(
  "실 Firestore auditTrail 문서: 문서 존재 · entries 1 · total 1(increment 반영)",
  inStore.status === 200 && entryCount === 1 && totalField === 1 && inStore.fields?.tenant?.stringValue === tenant,
  `status=${inStore.status} entries=${entryCount} total=${totalField}`,
);
check(
  "실 문서에 키 원문·uid 원문 없음",
  !JSON.stringify(inStore.fields ?? {}).includes(secret) && !JSON.stringify(inStore.fields ?? {}).includes(`u_${UID}`),
);

const removed = await json(`/api/slots/${slotId}`, cookie, { method: "DELETE" });
check("일회용 슬롯 삭제 200", removed.status === 200, `status=${removed.status}`);

const second = await json("/api/v1/audit?persisted=1", cookie);
check(
  "삭제 뒤 영속 기록: 최신순 slot.deleted → slot.created · total 2",
  JSON.stringify(second.body?.persisted?.entries?.map((entry) => entry.event)) === JSON.stringify(["slot.deleted", "slot.created"]) &&
    second.body?.persisted?.total === 2,
  `entries=${second.body?.persisted?.entries?.map((entry) => entry.event).join(",")}`,
);

const after = await readDoc();
const afterCount = after.fields?.entries?.arrayValue?.values?.length ?? 0;
const afterTotal = Number(after.fields?.total?.integerValue ?? NaN);
check(
  "실 Firestore 재확인: entries 2 · total 2",
  after.status === 200 && afterCount === 2 && afterTotal === 2,
  `status=${after.status} entries=${afterCount} total=${afterTotal}`,
);

// 정리: 테스트 테넌트 문서 삭제 → 남은 문서 0 확인
const deletedDoc = await fetch(docUrl(`auditTrail/${encodeURIComponent(tenant)}`), { method: "DELETE", headers: authed });
const gone = await readDoc();
check("테스트 문서 정리(삭제 200 · 재조회 404)", deletedDoc.status === 200 && gone.status === 404, `delete=${deletedDoc.status} read=${gone.status}`);

const slotsLeft = await fetch(docUrl(`users/${UID}/slots`), { headers: authed });
const slotsBody = await slotsLeft.json().catch(() => ({}));
check(
  "일회용 회원 슬롯 문서 남지 않음",
  slotsLeft.status === 404 || (slotsBody.documents ?? []).length === 0,
  `status=${slotsLeft.status} documents=${(slotsBody.documents ?? []).length}`,
);

const failed = results.filter((row) => !row.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
