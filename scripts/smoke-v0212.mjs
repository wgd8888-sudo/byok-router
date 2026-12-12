/**
 * v0.2.12 로컬 런타임 스모크.
 *
 * 두 단계로 나눠 **인스턴스(프로세스) 간 공유 캐시**를 실제로 확인한다.
 *  - `node scripts/smoke-v0212.mjs first`  : 서버 A 에서 목록을 읽어 데이터 캐시를 채운다(등록·무효화·감사 횡단 뷰 포함).
 *  - A 를 내리고 새 프로세스로 서버 B 를 띄운 뒤
 *  - `node scripts/smoke-v0212.mjs second` : B 의 메모리 저장소는 비어 있는데도 목록이 나오면 데이터 캐시가 공유된 것이다.
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3121 node scripts/smoke-v0212.mjs first
 */
import { createHmac } from "node:crypto";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3121";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";
const PHASE = process.argv[2] ?? "first";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function b64(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

/** 회원 세션 쿠키를 직접 서명한다(서버와 같은 형식). */
function cookieFor(uid, email, issuedAtMs) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor(issuedAtMs / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = Buffer.from("smoketest12").toString("base64url");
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

const LISTING_NAME = "스모크 공유 캐시 API";
const ALICE = cookieFor("u_smoke0212a", "smoke0212a@example.com", Date.now() - 5_000);
const BOB = cookieFor("u_smoke0212b", "smoke0212b@example.com", Date.now() - 4_000);

async function adminLogin() {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
  });
  return { status: response.status, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0] };
}

if (PHASE === "first") {
  const health = await call("/api/health");
  check(
    "health 200 & version 0.2.12",
    health.status === 200 && health.body?.version === "0.2.12",
    `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
  );
  check(
    "health marketCache 안내(태그·30초·무효화·폴백)",
    health.body?.marketCache?.tag === "market-public-listings" &&
      health.body?.marketCache?.revalidateSeconds === 30 &&
      (health.body?.marketCache?.invalidation ?? "").includes("revalidateTag") &&
      (health.body?.marketCache?.fallback ?? "").includes("process memory"),
    `tag=${health.body?.marketCache?.tag}`,
  );
  check(
    "health auditTrail.crossTenant 안내(20건·30초·관리자)",
    health.body?.auditTrail?.crossTenant?.api === "/api/v1/audit?persisted=1&owner=all" &&
      health.body?.auditTrail?.crossTenant?.maxTenants === 20 &&
      health.body?.auditTrail?.crossTenant?.ttlSeconds === 30,
    `maxTenants=${health.body?.auditTrail?.crossTenant?.maxTenants}`,
  );

  // 1) 첫 읽기 — 데이터 캐시가 비어 있으면 저장소에서 읽어 채운다.
  const initial = await call("/api/market/listings");
  check(
    "첫 목록: 데이터 캐시 경로(source=shared)",
    initial.status === 200 && initial.body?.source === "shared",
    `header=${initial.headers.get("x-market-listings")} total=${initial.body?.total}`,
  );

  const login = await adminLogin();
  check("관리자 로그인 200", login.status === 200 && login.cookie.startsWith("byok_admin_session="), `status=${login.status}`);

  // 2) 등록 → 캐시 무효화 → ?fresh=1 로 즉시 확인
  const created = await call("/api/market/listings", login.cookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: LISTING_NAME,
      description: "인스턴스 간 캐시 공유 스모크용 목록입니다",
      category: "public-data",
      endpointUrl: "https://api.example.com/weather",
      freeDailyLimit: 5,
    }),
  });
  check("마켓 목록 등록 201", created.status === 201, `status=${created.status} id=${created.body?.listing?.id}`);

  const freshAfterCreate = await call("/api/market/listings?fresh=1");
  check(
    "등록 직후 ?fresh=1 은 캐시를 건너뛰고 새 목록을 준다",
    freshAfterCreate.headers.get("x-market-listings") === "process; miss" &&
      (freshAfterCreate.body?.listings ?? []).some((listing) => listing.name === LISTING_NAME),
    `header=${freshAfterCreate.headers.get("x-market-listings")}`,
  );

  // 3) revalidateTag 이후의 일반 읽기 — stale-while-revalidate 라 첫 읽기는 이전 값일 수 있고,
  //    다음 읽기에서 새 값으로 갱신된다(클라이언트는 글 쓴 뒤 항상 ?fresh=1 을 쓴다).
  const sequence = [];
  let shown = -1;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const read = await call("/api/market/listings");
    const header = read.headers.get("x-market-listings");
    const hasNew = (read.body?.listings ?? []).some((listing) => listing.name === LISTING_NAME);
    sequence.push(`${attempt}:${header}${hasNew ? "+new" : ""}`);
    if (hasNew && shown < 0) shown = attempt;
    if (shown > 0 && attempt >= shown + 1) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  check(
    "무효화 후 일반 읽기가 새 목록으로 수렴한다(stale-while-revalidate)",
    shown > 0,
    `시도=${sequence.join(" / ")}`,
  );

  // 페이지 경로도 같은 공유 캐시를 쓴다(데이터 캐시 키는 번들 단위라 페이지·API 가 각각 공유된다).
  const marketPageA = await fetch(`${BASE}/market`);
  const htmlA = await marketPageA.text();
  check(
    "/market 첫 HTML 에 새 목록이 실린다(페이지도 공유 캐시 경로)",
    marketPageA.status === 200 && htmlA.includes(LISTING_NAME) && htmlA.includes("공유 캐시"),
    `status=${marketPageA.status} contains=${htmlA.includes(LISTING_NAME)}`,
  );

  const warmed = await call("/api/market/listings");
  const warmedHeader = warmed.headers.get("x-market-listings") ?? "";
  check(
    "두 번째 읽기는 데이터 캐시에서 바로 온다(shared; age)",
    warmedHeader.startsWith("shared; age="),
    `header=${warmedHeader}`,
  );

  // 4) 감사 횡단 뷰 — 테넌트 두 곳의 보안 이벤트를 한 번에 요약한다.
  for (const [cookie, label] of [
    [ALICE, "alice"],
    [BOB, "bob"],
  ]) {
    const slot = await call("/api/slots", cookie, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerId: "openai", label, apiKey: `sk-smoke0212-${label}-123456` }),
    });
    check(`회원 슬롯 등록(${label}) 201`, slot.status === 201, `status=${slot.status}`);
  }

  const allFirst = await call("/api/v1/audit?persisted=1&owner=all", login.cookie);
  const tenants = allFirst.body?.persistedAll?.tenants ?? [];
  check(
    "관리자 ?persisted=1&owner=all 이 전 테넌트 요약을 준다",
    allFirst.status === 200 &&
      allFirst.body?.persistedAll?.available === true &&
      tenants.length === 2 &&
      tenants.every((tenant) => tenant.selfValid && tenant.latest?.event === "slot.created"),
    `tenants=${tenants.length} scanned=${allFirst.body?.persistedAll?.scanned} truncated=${allFirst.body?.persistedAll?.truncated}`,
  );
  check(
    "전 테넌트 요약에 uid·이메일 원문이 없다",
    !JSON.stringify(allFirst.body?.persistedAll).includes("u_smoke0212") &&
      !JSON.stringify(allFirst.body?.persistedAll).includes("smoke0212a@example.com"),
    "tenant label only",
  );

  const allSecond = await call("/api/v1/audit?persisted=1&owner=all", login.cookie);
  const allFresh = await call("/api/v1/audit?persisted=1&owner=all&fresh=1", login.cookie);
  check(
    "전 테넌트 뷰는 30초 캐시를 쓴다(fresh 로 건너뛰기)",
    allSecond.body?.persistedAll?.cached === true && allFresh.body?.persistedAll?.cached === false,
    `cached=${allSecond.body?.persistedAll?.cached} fresh.cached=${allFresh.body?.persistedAll?.cached}`,
  );

  const aliceView = await call("/api/v1/audit?persisted=1&owner=all", ALICE);
  check(
    "회원에게는 전 테넌트 뷰를 주지 않는다(본인 테넌트만)",
    aliceView.body?.persistedAll === null &&
      aliceView.body?.persisted?.tenant === aliceView.body?.selfActor &&
      !JSON.stringify(aliceView.body).includes("u_smoke0212b"),
    `persistedAll=${JSON.stringify(aliceView.body?.persistedAll)} tenant=${aliceView.body?.persisted?.tenant}`,
  );

  const tenantOnly = await call(`/api/v1/audit?persisted=1&owner=${aliceView.body?.persisted?.tenant}`, login.cookie);
  check(
    "관리자는 테넌트를 지정하면 그 테넌트 기록을 자세히 본다",
    tenantOnly.body?.persisted?.entries?.length === 1 &&
      tenantOnly.body?.persisted?.entries?.[0]?.event === "slot.created" &&
      tenantOnly.body?.persistedAll === null,
    `events=${JSON.stringify(tenantOnly.body?.persisted?.entries?.map((entry) => entry.event))}`,
  );
}

if (PHASE === "second") {
  const health = await call("/api/health");
  check(
    "새 프로세스 health 200 & version 0.2.12",
    health.status === 200 && health.body?.version === "0.2.12",
    `storage=${health.body?.storage?.kind}`,
  );

  // 이 프로세스의 저장소는 비어 있다(인메모리). 목록이 보이면 데이터 캐시에서 온 것이다.
  // (/market 을 먼저 부른다 — 서버 초기 데이터도 같은 공유 캐시를 쓰는지 먼저 확인한다.)
  const marketPage = await fetch(`${BASE}/market`);
  const html = await marketPage.text();
  check(
    "/market 첫 HTML 에 이전 인스턴스의 목록이 실린다",
    marketPage.status === 200 && html.includes(LISTING_NAME),
    `status=${marketPage.status} contains=${html.includes(LISTING_NAME)}`,
  );

  const listings = await call("/api/market/listings");
  const header = listings.headers.get("x-market-listings") ?? "";
  const names = (listings.body?.listings ?? []).map((listing) => listing.name);
  check(
    "새 인스턴스가 빈 저장소에서도 이전 인스턴스의 목록을 준다(데이터 캐시 공유)",
    listings.status === 200 && names.includes(LISTING_NAME) && header.startsWith("shared; age="),
    `header=${header} names=${JSON.stringify(names)}`,
  );
  check(
    "공유 스냅샷에도 내부 메타(ownerId·authMode)가 없다",
    !JSON.stringify(listings.body?.listings).includes("ownerId") &&
      !JSON.stringify(listings.body?.listings).includes("authMode"),
    "public fields only",
  );

  // 새 프로세스의 전 테넌트 뷰 — 저장소가 비어 있으니 0곳이지만 형태는 정상이어야 한다.
  const login = await adminLogin();
  const audit = await call("/api/v1/audit?persisted=1&owner=all", login.cookie);
  check(
    "새 프로세스의 전 테넌트 뷰도 정상 응답(0곳·available)",
    audit.status === 200 && audit.body?.persistedAll?.available === true && audit.body?.persistedAll?.tenants?.length === 0,
    `tenants=${audit.body?.persistedAll?.tenants?.length} scanned=${audit.body?.persistedAll?.scanned}`,
  );
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${PHASE}: ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exitCode = 1;
