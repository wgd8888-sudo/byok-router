/**
 * v0.2.11 로컬 런타임 스모크.
 *  - /market 첫 HTML 에 공개 목록이 서버에서 실려 오는지(SSR 초기 데이터 + ItemList JSON-LD)
 *  - 30초 서버 캐시가 두 번째 요청에서 쓰이는지(더 빠르고 "서버 캐시" 문구)
 *  - 보안 감사 이벤트 영속 기록(auditTrail)이 슬롯 생성/삭제 뒤 /api/v1/audit?persisted=1 에 남는지
 * 실행: BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... node scripts/smoke-v0211.mjs
 *      (next start 가 SMOKE_BASE 기본값 3115 에서 떠 있는 상태)
 */
const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3115";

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
  return { status: response.status, body, text, headers: response.headers };
}

// 0) health — 새 버전과 영속 감사 기록 광고
const health = await json("/api/health");
check(
  "health 200 & version 0.2.11",
  health.status === 200 && health.body?.version === "0.2.11",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
check(
  "health auditTrail 안내(컬렉션·40건·시간당 120회·API)",
  health.body?.auditTrail?.collection === "auditTrail" &&
    health.body?.auditTrail?.keptPerTenant === 40 &&
    health.body?.auditTrail?.maxWritesPerHour === 120 &&
    health.body?.auditTrail?.api === "/api/v1/audit?persisted=1" &&
    (health.body?.auditTrail?.events ?? []).includes("session.revoke_all") &&
    (health.body?.features?.audit ?? "").includes("auditTrail"),
  `collection=${health.body?.auditTrail?.collection} kept=${health.body?.auditTrail?.keptPerTenant}`,
);

// 1) 관리자 로그인 → 마켓에 목록 1건 등록
const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
});
const adminCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
check("관리자 로그인 200", login.status === 200 && adminCookie.startsWith("byok_admin_session="), `status=${login.status}`);

const listingName = "스모크 날씨 API";
const created = await json("/api/market/listings", adminCookie, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: listingName,
    description: "스모크용 공개 목록입니다",
    category: "public-data",
    endpointUrl: "https://api.example.com/weather",
    docsUrl: "https://docs.example.com/weather",
    freeDailyLimit: 10,
  }),
});
check("마켓 목록 등록 201", created.status === 201, `status=${created.status} id=${created.body?.listing?.id}`);

// 2) /market 첫 HTML — 비로그인에게도 목록이 실려 온다(SSR)
const firstStart = Date.now();
const marketResponse = await fetch(`${BASE}/market`);
const marketHtml = await marketResponse.text();
const firstMs = Date.now() - firstStart;
check(
  "/market 200 · HTML 에 목록 이름·설명·data-testid",
  marketResponse.status === 200 &&
    marketHtml.includes(listingName) &&
    marketHtml.includes("스모크용 공개 목록입니다") &&
    marketHtml.includes('data-testid="market-data-source"'),
  `status=${marketResponse.status} bytes=${marketHtml.length} ${firstMs}ms`,
);
check(
  "/market HTML 에 ItemList JSON-LD(크롤러용)",
  marketHtml.includes("application/ld+json") && marketHtml.includes('"ItemList"') && marketHtml.includes('"numberOfItems":1'),
  `jsonLd=${marketHtml.includes('"@type":"ItemList"')}`,
);
check(
  "/market HTML 에 내부 메타(ownerId·authMode·키 봉투) 없음",
  !marketHtml.includes("ownerId") && !marketHtml.includes("authMode") && !marketHtml.includes("keyEnvelope"),
);
check("첫 요청은 저장소에서 읽는다(서버 캐시 아님)", marketHtml.includes("서버에서 바로 읽은 목록"), `first=${firstMs}ms`);

// 3) 두 번째 요청 — 30초 서버 캐시
const secondStart = Date.now();
const secondResponse = await fetch(`${BASE}/market`);
const secondHtml = await secondResponse.text();
const secondMs = Date.now() - secondStart;
check(
  "두 번째 /market 은 서버 캐시에서 바로(더 빠르거나 같음)",
  secondResponse.status === 200 && secondHtml.includes("서버 캐시에서 바로 표시") && secondHtml.includes(listingName),
  `first=${firstMs}ms second=${secondMs}ms`,
);
check(
  "캐시 응답이 첫 응답보다 느리지 않다",
  secondMs <= firstMs,
  `first=${firstMs}ms second=${secondMs}ms`,
);

const apiList = await json("/api/market/listings");
check(
  "공개 API 목록 200 · 공개 필드만",
  apiList.status === 200 &&
    apiList.body?.listings?.length === 1 &&
    !JSON.stringify(apiList.body).includes("ownerId") &&
    !JSON.stringify(apiList.body).includes("authMode"),
  `x-market-listings=${apiList.headers.get("x-market-listings")}`,
);

// 4) 보안 이벤트 영속 기록 — 슬롯 생성
const slotResponse = await json("/api/slots", adminCookie, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ providerId: "openai", label: "스모크 키", apiKey: "sk-smoke-0211-1234567890" }),
});
const slotId = slotResponse.body?.slot?.id;
check("슬롯 등록 201", slotResponse.status === 201 && typeof slotId === "string", `status=${slotResponse.status} slot=${slotId}`);

const noPersisted = await json("/api/v1/audit", adminCookie);
check(
  "persisted 미요청이면 null + 방법 안내",
  noPersisted.status === 200 && noPersisted.body?.persisted === null && String(noPersisted.body?.persistedHow).includes("persisted=1"),
  `persisted=${JSON.stringify(noPersisted.body?.persisted)}`,
);

const persisted = await json("/api/v1/audit?owner=me&persisted=1", adminCookie);
const trail = persisted.body?.persisted;
check(
  "영속 기록: available · slot.created · selfValid · 테넌트 라벨",
  persisted.status === 200 &&
    trail?.available === true &&
    trail?.selfValid === true &&
    trail?.entries?.[0]?.event === "slot.created" &&
    String(trail?.tenant ?? "").startsWith("t_"),
  `entries=${trail?.entries?.map((entry) => entry.event).join(",")} tenant=${trail?.tenant} total=${trail?.total}`,
);
check(
  "영속 기록에 uid·키·이메일 원문 없음",
  !JSON.stringify(trail ?? {}).includes("sk-smoke-0211") &&
    !JSON.stringify(trail ?? {}).includes("u_") &&
    !JSON.stringify(trail ?? {}).includes("@example.com"),
);

// 5) 슬롯 삭제 → 영속 기록 최신순 2건
const removed = await json(`/api/slots/${slotId}`, adminCookie, { method: "DELETE" });
check("슬롯 삭제 200", removed.status === 200, `status=${removed.status}`);
const afterDelete = await json("/api/v1/audit?owner=me&persisted=1", adminCookie);
check(
  "삭제 뒤 영속 기록: slot.deleted → slot.created 최신순 2건",
  JSON.stringify(afterDelete.body?.persisted?.entries?.map((entry) => entry.event)) === JSON.stringify(["slot.deleted", "slot.created"]) &&
    afterDelete.body?.persisted?.total === 2,
  `entries=${afterDelete.body?.persisted?.entries?.map((entry) => entry.event).join(",")} total=${afterDelete.body?.persisted?.total}`,
);

// 6) 비로그인은 감사 API 자체가 401
const anonAudit = await json("/api/v1/audit?persisted=1");
check("비로그인 audit 401", anonAudit.status === 401, `status=${anonAudit.status}`);

// 7) /console 배포 청크에 영속 감사 기록 화면 문구
const consoleResponse = await fetch(`${BASE}/console`);
const consoleHtml = await consoleResponse.text();
const chunks = [...new Set(consoleHtml.match(/\/_next\/static\/chunks\/[A-Za-z0-9._-]+\.js/g) ?? [])];
let bundleHit = false;
for (const path of chunks) {
  const chunk = await fetch(`${BASE}${path}`);
  const text = await chunk.text();
  if (text.includes("영속 감사 기록") && text.includes("persisted-audit")) {
    bundleHit = true;
    console.log(`  console chunk: ${path}`);
    break;
  }
}
check("console 청크에 '영속 감사 기록'·data-testid", bundleHit, `${chunks.length} chunks`);

const failed = results.filter((row) => !row.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
