/**
 * v0.2.18 로컬 런타임 스모크 — 추이 접근성 요약 표(백로그 #32) + 관리자 전체 뷰 테넌트별 추이(백로그 #33).
 *
 * 확인하는 것
 *  1. health 0.2.18 · `proxyStats.trend.accessibleTable` · `proxyStats.trend.tenantDrilldown` · `features.trend`.
 *  2. 비로그인 `GET /api/v1/proxy/stats` 401 · `POST /api/v1/proxy/stats/prune` 401.
 *  3. 회원 조회 응답의 `rows[]` 에 요약 표·테넌트 필터가 쓰는 값이 모두 있다(calls·success·attempts·fallbacks·latencyMsAvg).
 *  4. 프록시 호출 1회 → 오늘 행 1건(요약 표 1줄 값 채워짐).
 *  5. 관리자 전체 뷰: `rows[]` 각 행에 `tenant` 가 있고, `shared.tenantRows` 가 배열(추가 읽기 없이 테넌트별 추이 필터용).
 *  6. `/console` 배포 청크에 요약 표(`proxy-stats-trend-summary-table`·\"표로 보기\"·\"기간 최소\"·\"기간 최대\"·\"기록일\")와
 *     테넌트 선택(`proxy-stats-trend-tenant`·\"전체 테넌트 합산\"·\"테넌트별 추이\") 문구.
 *
 * 실행 예:
 *   BYOK_ADMIN_PASSWORD=... BYOK_SESSION_SECRET=... SMOKE_BASE=http://127.0.0.1:3138 \
 *     node scripts/smoke-v0218.mjs
 */
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:3138";
const SECRET = process.env.BYOK_SESSION_SECRET ?? "";
const LABEL = "byok-router::session-signing::v1";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const b64 = (value) => Buffer.from(value, "utf8").toString("base64url");

function cookieFor(uid, email) {
  const key = createHmac("sha256", LABEL).update(SECRET).digest();
  const iat = Math.floor((Date.now() - 5_000) / 1000);
  const exp = iat + 60 * 60 * 24 * 7;
  const nonce = b64("smoke0218");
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

function chunksContain(needles) {
  const dir = join(process.cwd(), ".next", "static", "chunks");
  const found = new Set();
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) {
        walk(next);
        continue;
      }
      if (!entry.name.endsWith(".js")) continue;
      const text = readFileSync(next, "utf8");
      for (const needle of needles) if (text.includes(needle)) found.add(needle);
    }
  };
  try {
    walk(dir);
  } catch {
    return new Set();
  }
  return found;
}

const ALICE = cookieFor("u_smoke0218a", "smoke0218a@example.com");
const jsonHeaders = { "content-type": "application/json" };
const TODAY = new Date().toISOString().slice(0, 10);

// 1) health
const health = await call("/api/health");
check(
  "health 200 & version 0.2.18",
  health.status === 200 && health.body?.version === "0.2.18",
  `version=${health.body?.version} mode=${health.body?.mode} storage=${health.body?.storage?.kind}`,
);
const trend = health.body?.proxyStats?.trend;
check(
  "health proxyStats.trend — 접근성 표 메타",
  String(trend?.accessibleTable).includes("<details>") &&
    String(trend?.accessibleTable).includes("<table>") &&
    String(trend?.accessibleTable).includes("min/max") &&
    String(trend?.accessibleTable).includes("recorded days"),
  trend?.accessibleTable,
);
check(
  "health proxyStats.trend — 테넌트별 추이 전환 메타(추가 읽기 없음)",
  String(trend?.tenantDrilldown).includes("owner=all") &&
    String(trend?.tenantDrilldown).includes("tenantRows") &&
    String(trend?.tenantDrilldown).includes("no extra Firestore reads") &&
    String(trend?.tenantDrilldown).includes("60-doc"),
  trend?.tenantDrilldown,
);
check(
  "health features.trend — 요약 표·테넌트별 전환 문구",
  typeof health.body?.features?.trend === "string" &&
    health.body.features.trend.includes("<details>/<table>") &&
    health.body.features.trend.includes("shared.tenantRows"),
  health.body?.features?.trend,
);

// 2) 비로그인 가드
const anonymousStats = await call("/api/v1/proxy/stats");
check("비로그인 통계 401", anonymousStats.status === 401, `status=${anonymousStats.status}`);
const anonymousPrune = await call("/api/v1/proxy/stats/prune", null, {
  method: "POST",
  headers: jsonHeaders,
  body: "{}",
});
check("비로그인 정리 401", anonymousPrune.status === 401, `status=${anonymousPrune.status}`);

// 3) 회원 빈 상태
const emptyView = await call("/api/v1/proxy/stats?days=7&fresh=1", ALICE);
check(
  "회원 빈 상태 — scope self · rows 0",
  emptyView.status === 200 && emptyView.body?.scope === "self" && (emptyView.body?.rows ?? []).length === 0,
  `scope=${emptyView.body?.scope} rows=${(emptyView.body?.rows ?? []).length}`,
);

// 4) 프록시 호출 1회 → 오늘 행(요약 표·테넌트 필터 입력)
const slot = await call("/api/slots", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({
    providerId: "openai",
    label: "스모크18",
    apiKey: "sk-smoke0218-1234567890abcdef",
    monthlyQuota: 100,
    tier: "personal",
  }),
});
check("슬롯 등록 201", slot.status === 201, `status=${slot.status}`);
const proxied = await call("/api/v1/proxy", ALICE, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ providerId: "openai" }),
});
check("프록시 호출 200", proxied.status === 200, `status=${proxied.status}`);

const todayView = await call("/api/v1/proxy/stats?days=1&fresh=1", ALICE);
const todayRow = (todayView.body?.rows ?? [])[0];
check(
  "요약 표 입력 필드 — calls·success·attempts·fallbacks·latencyMsAvg",
  todayRow?.dayKey === TODAY &&
    todayRow?.calls === 1 &&
    todayRow?.success === 1 &&
    typeof todayRow?.attempts === "number" &&
    typeof todayRow?.fallbacks === "number" &&
    typeof todayRow?.latencyMsAvg === "number",
  JSON.stringify(todayRow ?? null),
);
check(
  "통계 응답 Cache-Control no-store 유지",
  String(todayView.headers.get("cache-control") ?? "").includes("no-store"),
  todayView.headers.get("cache-control"),
);

// 5) 관리자 로그인 → 전체 뷰(행마다 tenant · shared.tenantRows 배열)
const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ password: process.env.BYOK_ADMIN_PASSWORD }),
});
const adminCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
check("관리자 로그인 200", login.status === 200 && adminCookie.startsWith("byok_admin_session="), null);
const adminView = await call("/api/v1/proxy/stats?fresh=1", adminCookie);
const adminRows = adminView.body?.rows ?? [];
const adminTenants = (adminView.body?.tenants ?? []).map((tenant) => tenant.tenant);
check(
  "관리자 뷰 isAdmin true · scope all · rows 각 행에 tenant",
  adminView.status === 200 &&
    adminView.body?.isAdmin === true &&
    adminView.body?.scope === "all" &&
    adminRows.length > 0 &&
    adminRows.every((row) => typeof row.tenant === "string" && row.tenant.startsWith("t_")) &&
    adminRows.some((row) => row.dayKey === TODAY && row.calls >= 1),
  `rows=${adminRows.length} tenants=${adminTenants.join(",")}`,
);
check(
  "관리자 전체 뷰 — 테넌트 선택지(tenants) · shared.tenantRows 배열(추가 읽기 없음)",
  adminTenants.length > 0 &&
    adminView.body?.shared?.scope === "all" &&
    Array.isArray(adminView.body?.shared?.tenantRows) &&
    adminView.body?.read?.readCap === 60 &&
    adminView.body?.read?.ttlSeconds === 30,
  `tenants=${adminTenants.length} tenantRows=${adminView.body?.shared?.tenantRows?.length} readCap=${adminView.body?.read?.readCap} ttl=${adminView.body?.read?.ttlSeconds}`,
);
check(
  "관리자 전체 뷰 — 공유 tenantRows 행에도 tenant·dayKey 형태 유지",
  (adminView.body?.shared?.tenantRows ?? []).every(
    (row) => typeof row.tenant === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(row.dayKey)),
  ),
  `tenantRows=${adminView.body?.shared?.tenantRows?.length ?? 0}`,
);

// 6) 콘솔 청크
const needles = [
  "-summary-table",
  "-summary-row-",
  "-summary-latest-",
  "표로 보기",
  "기간 최소",
  "기간 최대",
  "기록일",
  "기록일 기준입니다",
  "proxy-stats-trend-tenant",
  "테넌트별 추이",
  "전체 테넌트 합산",
  "공유 호출 추이 (전체 소유 테넌트 합산)",
  "proxy-share-trend-none",
];
const chunks = chunksContain(needles);
check(
  "콘솔 청크에 접근성 요약 표·테넌트별 추이 문구",
  needles.every((needle) => chunks.has(needle)),
  `found=${chunks.size}/${needles.length} missing=${needles.filter((needle) => !chunks.has(needle)).join(",")}`,
);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n총 ${results.length - failed.length}/${results.length} 통과`);
if (failed.length > 0) process.exit(1);
