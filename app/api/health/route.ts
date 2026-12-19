import { evaluateSlot } from "@/src/lib/router-engine";
import { jsonOk } from "@/src/lib/http";
import { authConfig } from "@/src/lib/auth";
import {
  AUDIT_TRAIL,
  AUDIT_TRAIL_CROSS_MAX_TENANTS,
  AUDIT_TRAIL_CROSS_TTL_MS,
  AUDIT_TRAIL_LIMIT,
  AUDIT_TRAIL_MAX_WRITES_PER_HOUR,
  AUDIT_TRAIL_NOTE,
  PERSISTED_AUDIT_EVENTS,
} from "@/src/lib/audit-trail";
import { PUBLIC_LISTINGS_TTL_MS } from "@/src/lib/market";
import { MARKET_LISTINGS_TAG, MARKET_SHARED_REVALIDATE_S } from "@/src/lib/market-shared";
import {
  PROXY_STATS,
  PROXY_STATS_FLUSH_EVENTS,
  PROXY_STATS_FLUSH_INTERVAL_MS,
  PROXY_STATS_MAX_DAYS,
  PROXY_STATS_MAX_WRITES_PER_HOUR,
  PROXY_STATS_NOTE,
  PROXY_STATS_READ_CAP,
  PROXY_STATS_TTL_MS,
  proxyStatsEnabled,
} from "@/src/lib/proxy-stats";
import {
  PROXY_SHARE_STATS,
  PROXY_SHARE_STATS_ALL_READ_CAP,
  PROXY_SHARE_STATS_CALLER_CAP,
  PROXY_SHARE_STATS_FLUSH_EVENTS,
  PROXY_SHARE_STATS_FLUSH_INTERVAL_MS,
  PROXY_SHARE_STATS_MAX_BUCKETS,
  PROXY_SHARE_STATS_MAX_DAYS,
  PROXY_SHARE_STATS_MAX_PENDING,
  PROXY_SHARE_STATS_MAX_WRITES_PER_HOUR,
  PROXY_SHARE_STATS_NOTE,
  PROXY_SHARE_STATS_TTL_MS,
} from "@/src/lib/proxy-share-stats";
import {
  STATS_RETENTION_COLLECTIONS,
  STATS_RETENTION_DEFAULT_DAYS,
  STATS_RETENTION_DELETE_CAP,
  STATS_RETENTION_MAX_DAYS,
  STATS_RETENTION_MIN_DAYS,
  STATS_RETENTION_SCAN_CAP,
} from "@/src/lib/stats-retention";
import {
  STATS_PRUNE_AUTOMATION_ACTOR,
  STATS_PRUNE_AUTOMATION_NOTE,
  STATS_PRUNE_TOKEN_ENV,
  STATS_PRUNE_TOKEN_HEADER,
  STATS_PRUNE_TOKEN_MIN_LENGTH,
  pruneAutomationConfigured,
} from "@/src/lib/prune-automation";
import { PROVIDER_FREE_LIMITS, describeFreeLimit } from "@/src/lib/provider-limits";
import { CATEGORY_META, CATEGORY_ORDER, PROVIDER_LIST } from "@/src/lib/providers";
import { firestoreConfigured, firestoreCredentialMode, firestoreLastError } from "@/src/lib/repository";
import { getRuntime } from "@/src/lib/runtime";
import { SITE_VERSION } from "@/src/lib/site";
import { MAX_BODY_BYTES, MAX_SLOTS } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const runtime = await getRuntime();
  const slots = await runtime.repository.list();
  const now = Date.now();
  const evaluations = slots.map((slot) => evaluateSlot(slot, now));
  const auth = authConfig();
  const firestoreMode = firestoreCredentialMode();

  return jsonOk({
    ok: true,
    service: "byok-router",
    version: SITE_VERSION,
    stage: "phase-2-multitenant",
    mode: runtime.mode,
    demoReason: runtime.demoReason,
    timestamp: new Date(now).toISOString(),
    kek: {
      source: runtime.kek.source,
      idPrefix: runtime.kek.id.slice(0, 8),
      algorithm: "AES-256-GCM envelope (per-record DEK)",
      rotationReady: true,
    },
    storage: {
      kind: runtime.repository.kind,
      firestoreConfigured: firestoreConfigured(),
      credentialMode: runtime.repository.kind === "firestore" ? firestoreMode : null,
      lastError: firestoreLastError(),
      note:
        runtime.repository.kind === "firestore"
          ? `Firestore REST 저장소 사용 중 (${firestoreMode ?? "unknown"})`
          : firestoreLastError()
            ? `Firestore 초기화 실패로 인메모리 폴백: ${firestoreLastError()}`
            : "인메모리 저장소(프로세스 재시작 시 초기화). Firestore 자격증명을 넣으면 자동 전환됩니다.",
    },
    /** 카운터 자기 점검 — 이 경로는 쓰기를 동반하므로 매 요청 자동 실행하지 않는다(수동·제한적). */
    counters: {
      selfCheck: "/api/health/counters?run=1",
      collection: "healthChecks",
      maxWritesPerRun: 3,
      minIntervalSeconds: 60,
      hourlyCap: 20,
      requires: "admin session (BYOK_ADMIN_PASSWORD) + ?run=1",
      note: "테스트 문서 1건을 만들어 updateMask+increment 로 더하고, 다시 읽어 확인한 뒤 삭제합니다. 매 요청 점검이 아니므로 무료 쓰기 한도를 낭비하지 않습니다.",
    },
    /** 보안 감사 이벤트 영속화 — 테넌트별 문서 1건, 최근 40건, 시간당 쓰기 상한. */
    auditTrail: {
      collection: AUDIT_TRAIL,
      events: PERSISTED_AUDIT_EVENTS,
      keptPerTenant: AUDIT_TRAIL_LIMIT,
      maxWritesPerHour: AUDIT_TRAIL_MAX_WRITES_PER_HOUR,
      api: "/api/v1/audit?persisted=1",
      crossTenant: {
        api: "/api/v1/audit?persisted=1&owner=all",
        maxTenants: AUDIT_TRAIL_CROSS_MAX_TENANTS,
        ttlSeconds: Math.round(AUDIT_TRAIL_CROSS_TTL_MS / 1000),
        requires: "admin session",
      },
      note: AUDIT_TRAIL_NOTE,
    },
    /** 공개 마켓 목록 캐시 — 인스턴스 간(데이터 캐시) + 프로세스 폴백. */
    marketCache: {
      shared: "next data cache (unstable_cache)",
      tag: MARKET_LISTINGS_TAG,
      revalidateSeconds: MARKET_SHARED_REVALIDATE_S,
      fallback: `process memory (${PUBLIC_LISTINGS_TTL_MS / 1000}s)`,
      invalidation: "create/pause/delete → revalidateTag",
      header: "X-Market-Listings: shared|process",
      note: "응답의 Cache-Control 은 /api no-store 그대로입니다. 서버 내부 캐시만 인스턴스 간에 공유합니다.",
    },
    /** 프록시 호출 일일 요약 — 테넌트×날짜 문서, 버퍼링으로 쓰기를 묶는다. */
    proxyStats: {
      collection: PROXY_STATS,
      enabled: proxyStatsEnabled(),
      api: "/api/v1/proxy/stats?days=7",
      flush: {
        eventsPerFlush: PROXY_STATS_FLUSH_EVENTS,
        intervalSeconds: Math.round(PROXY_STATS_FLUSH_INTERVAL_MS / 1000),
        maxWritesPerHour: PROXY_STATS_MAX_WRITES_PER_HOUR,
      },
      maxDays: PROXY_STATS_MAX_DAYS,
      readCap: PROXY_STATS_READ_CAP,
      ttlSeconds: Math.round(PROXY_STATS_TTL_MS / 1000),
      /** 보관 정책 — 오래된 날짜 문서 정리(v0.2.16). */
      retentionDays: STATS_RETENTION_DEFAULT_DAYS,
      retentionRange: { minDays: STATS_RETENTION_MIN_DAYS, maxDays: STATS_RETENTION_MAX_DAYS },
      pruneApi: "/api/v1/proxy/stats/prune (POST — admin session, or Authorization: Bearer with BYOK_STATS_PRUNE_TOKEN)",
      pruneLimits: {
        scanCap: STATS_RETENTION_SCAN_CAP,
        deleteCap: STATS_RETENTION_DELETE_CAP,
        collections: [...STATS_RETENTION_COLLECTIONS],
      },
      /** 자동 정리 토큰(v0.2.19) — 환경변수 미설정이면 비활성화. 설정 여부만 알리고 토큰 값은 싣지 않는다. */
      pruneAutomation: {
        api: "/api/v1/proxy/stats/prune (POST)",
        envVar: STATS_PRUNE_TOKEN_ENV,
        header: `Authorization: Bearer <token> | ${STATS_PRUNE_TOKEN_HEADER}`,
        configured: pruneAutomationConfigured(),
        minTokenLength: STATS_PRUNE_TOKEN_MIN_LENGTH,
        actor: STATS_PRUNE_AUTOMATION_ACTOR,
        note: STATS_PRUNE_AUTOMATION_NOTE,
      },
      /** 추이 시각화 — 클라이언트가 `rows[]` 로 그리는 순수 SVG(v0.2.17) + 접근성 표·테넌트별 전환(v0.2.18). */
      trend: {
        source: "/api/v1/proxy/stats → rows[] (client-side, no extra reads)",
        chart: "inline SVG sparkline (no chart library, 0 cost)",
        metrics: ["calls", "successRate", "latencyMsAvg", "fallbackRate"],
        delta: "last two recorded days — gap-aware, %p for rates, ms for latency",
        emptyState: "0일 기록 → 빈 상태 문구 · 1일 기록 → 점 + 비교할 이전 기록 없음",
        accessibleTable:
          "collapsible <details> + <table> per metric: latest · previous · day-over-day delta · period min/max · recorded days (screen-reader friendly, copyable)",
        tenantDrilldown:
          "admin owner=all view → select a tenant to re-render executor (rows[]) and shared (shared.tenantRows[]) trends from already-read rows; no extra Firestore reads, 60-doc read cap and 30s cache unchanged",
        note: "기록 없는 날짜는 성공률·지연 선을 끊고(모름), 호출 수는 0 으로 본다. 표시 전용이라 저장소 읽기를 더 하지 않습니다.",
      },
      /** 키 소유자 관점 공유 호출 요약(별도 컬렉션). */
      share: {
        collection: PROXY_SHARE_STATS,
        api: "/api/v1/proxy/stats?days=7 (shared)",
        callerCap: PROXY_SHARE_STATS_CALLER_CAP,
        maxDays: PROXY_SHARE_STATS_MAX_DAYS,
        ttlSeconds: Math.round(PROXY_SHARE_STATS_TTL_MS / 1000),
        flush: {
          eventsPerFlush: PROXY_SHARE_STATS_FLUSH_EVENTS,
          intervalSeconds: Math.round(PROXY_SHARE_STATS_FLUSH_INTERVAL_MS / 1000),
          maxWritesPerHour: PROXY_SHARE_STATS_MAX_WRITES_PER_HOUR,
          maxBuckets: PROXY_SHARE_STATS_MAX_BUCKETS,
          maxPendingEvents: PROXY_SHARE_STATS_MAX_PENDING,
        },
        writes:
          `공유 호출도 ${PROXY_SHARE_STATS_FLUSH_EVENTS}건 또는 ` +
          `${PROXY_SHARE_STATS_FLUSH_INTERVAL_MS / 1000}초마다 1쓰기(인스턴스당 시간 ` +
          `${PROXY_SHARE_STATS_MAX_WRITES_PER_HOUR}회 상한, 실패 시 델타 유지)`,
        /** 관리자 전체 뷰 — 컬렉션 상한 읽기. */
        allView: {
          api: "/api/v1/proxy/stats?owner=all (shared)",
          readCap: PROXY_SHARE_STATS_ALL_READ_CAP,
          ttlSeconds: Math.round(PROXY_SHARE_STATS_TTL_MS / 1000),
          truncated: true,
          scope: "admin only (member: own tenant)",
        },
        note: PROXY_SHARE_STATS_NOTE,
      },
      note: PROXY_STATS_NOTE,
    },
    /** 확인된 provider 무료 티어 한도(안내·일일 한도 쿨다운용). */
    providerLimits: Object.values(PROVIDER_FREE_LIMITS).map((profile) => ({
      providerId: profile.providerId,
      label: profile.label,
      effectiveFrom: profile.effectiveFrom,
      headline: describeFreeLimit(profile),
      docsUrl: profile.docsUrl,
      note: profile.note,
    })),
    auth: {
      locked: auth.locked,
      mode: auth.locked ? "admin-session" : "open-demo",
      sessionTtlSeconds: auth.ttlSeconds,
      secretSource: auth.sessionSecretSource,
      protectedEndpoints: [
        "/api/slots",
        "/api/slots/:id",
        "/api/slots/:id/cooldown",
        "/api/v1/proxy",
        "/api/v1/audit",
        "/api/share/invites",
        "/api/share/redeem",
        "/api/v1/share/:code",
        "/api/market/listings (POST)",
        "/api/market/listings/mine",
        "/api/market/history (GET·DELETE)",
        "/api/v1/market/:id/call",
        "/api/auth/logout-all",
      ],
      note: auth.locked
        ? "BYOK_ADMIN_PASSWORD 가 설정되어 관리자 세션 없이는 보호된 API 가 401 을 반환합니다."
        : "BYOK_ADMIN_PASSWORD 미설정 — 누구나 접근 가능한 로컬 데모 모드입니다. 공개 배포 전 반드시 설정하세요.",
    },
    slots: {
      total: evaluations.length,
      healthy: evaluations.filter((entry) => entry.health === "healthy").length,
      cooldown: evaluations.filter((entry) => entry.health === "cooldown").length,
      paused: evaluations.filter((entry) => entry.health === "paused").length,
      exhausted: evaluations.filter((entry) => entry.health === "exhausted").length,
    },
    categories: CATEGORY_ORDER.map((category) => ({
      id: category,
      label: CATEGORY_META[category].label,
      providers: PROVIDER_LIST.filter((provider) => provider.category === category).map((provider) => provider.id),
    })),
    features: {
      memberAuth: "firebase-id-token (RS256 via public x509)",
      tenantIsolation: "ownerId-scoped slot repository",
      sharing: "invite code + per-day cap + expiry + category scope",
      market:
        "credits + free daily limit, no payment collection; in-app call console (/market); per-caller call history (no body/keys, clearable); public listings served from a cross-instance Next data cache (30s, tag-invalidated on create/pause/delete) with a per-process fallback",
      audit:
        "hash chain with per-tenant actor labels (hashed, no uid); /api/v1/audit?owner=me|t_… — admin: all or one tenant, member: own tenant only; security events mirrored to auditTrail/{tenant label} (last 40, 120 writes/hour per instance) and returned with ?persisted=1; admin ?persisted=1&owner=all returns a cross-tenant summary (max 20 docs read, 30s in-process cache)",
      sessions:
        "stateless HMAC user sessions + server-side revocation (userSessionMeta/{uid}.revokedBefore, 15s read cache): POST /api/auth/logout-all invalidates every earlier token and best-effort revokes Firebase IDP refresh tokens (Identity Toolkit accounts:update validSince) — router revocation always wins, idpRevoked/idpReason report the IDP outcome; the outcome is stored on the same userSessionMeta doc (idpRevoked/idpReason/idpCode/idpVersion, no uid or token) and surfaced as lastLogoutAll in /api/auth/session and /dashboard — also for a signature-valid revoked cookie (so the '세션 종료' screen shows when and whether the IDP was cut; no uid/email in the summary); admin sessions are cookie-clear only",
      counters:
        "GET /api/health/counters?run=1 (admin session, explicit, 60s/20-per-hour, 3 writes/run): creates one test doc, increments it (updateMask + increment), reads it back and deletes it — fails with 503 if the counter transform is silently ignored",
      proxyStats:
        "proxy outcomes aggregated per tenant per UTC day into proxyStatsDaily/{t_…}_{YYYY-MM-DD} (calls/success/failed/blocked/attempts/fallbacks/latency totals, max latency monotonic) — buffered: one write per 8 calls or 60s, 240 writes/hour per instance, failures keep the buffer; GET /api/v1/proxy/stats reads the last 7 days (member: own tenant only, admin: all with a 60-doc read cap, 30s cache); no uid/email/keys/body/path stored; share calls are counted for the key owner in proxyShareStatsDaily with the same buffering rules (8 calls or 60s, 240 writes/hour, distinct caller labels capped at 50) and returned as `shared` — admin ?owner=all reads the collection up to 60 docs and summarises per owner tenant (truncated flag, 30s cache); /console draws gap-aware sparklines (calls / success rate / avg latency) as inline SVG from rows[] with day-over-day delta badges",
      providerLimits:
        "declared free-tier limits for providers whose values changed (Groq: 10 RPM / 100 RPD per model, org-scoped, effective 2026-12-14) — used for UI notes and to extend a 429 cooldown to the next UTC midnight when a daily quota looks exhausted; response headers stay the primary signal",
      trend:
        "client-side daily trend from proxyStats rows[] (calls, success rate, avg latency, fallback rate): pure inline SVG sparklines (no chart library), gaps break rate/latency lines and count as 0 calls, day-over-day delta compares the last two recorded days and reports skipped days; no extra storage reads; a collapsible <details>/<table> summary lists latest, previous, delta, period min/max and recorded days per metric; admin all view can drill into a single tenant's executor and shared trends from the already-read rows (shared.tenantRows, no extra reads)",
      pruneAutomation:
        "scheduled stats prune via a dedicated token: POST /api/v1/proxy/stats/prune with Authorization: Bearer <BYOK_STATS_PRUNE_TOKEN> (or x-byok-prune-token) — disabled unless the env var is set (24+ chars), constant-time sha256 compare, same retention clamp and scan 40 / delete 20 caps as the admin session path, audited as stats.prune with a separate actor label, token never echoed or logged",
    },
    providers: PROVIDER_LIST.map((provider) => ({
      id: provider.id,
      name: provider.name,
      host: provider.host,
      auth: provider.auth,
      paths: provider.allowedPathPrefixes.length,
    })),
    guards: {
      ssrfAllowlist: true,
      methodAllowlist: ["GET", "POST"],
      redirect: "blocked",
      maxBodyBytes: MAX_BODY_BYTES,
      maxSlots: MAX_SLOTS,
      cooldown: "exponential 1s→5m, key error 15m, retry-after 최대 6h",
      caps: "per-minute / per-day",
      upstreamLimits:
        "x-ratelimit-remaining-requests/tokens · retry-after · reset 파싱 → 잔여 0/임박 슬롯 선제 우회",
    },
  });
}
