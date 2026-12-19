"use client";

import { Activity, CircleAlert, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { collectTrendTenants, filterTrendRowsByTenant } from "@/src/lib/proxy-stats-trend";
import { ProxyStatsTrend } from "./proxy-stats-trend";

interface StatsRow {
  tenant: string;
  dayKey: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  latencyMsAvg: number;
  latencyMsMax: number;
  lastCode: string | null;
  lastProvider: string | null;
  updatedAt: number;
}

interface TenantSummary {
  tenant: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  days: number;
  updatedAt: number;
}

interface ShareStatsRow {
  dayKey: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  attempts: number;
  fallbacks: number;
  latencyMsAvg: number;
  latencyMsMax: number;
  lastCode: string | null;
  lastProvider: string | null;
  callers: number;
  updatedAt: number;
}

interface ShareTenantSummary {
  tenant: string;
  calls: number;
  success: number;
  failed: number;
  blocked: number;
  days: number;
  callers: number;
  callersCapped: boolean;
  latencyMsAvg: number;
  latencyMsMax: number;
  lastCode: string | null;
  updatedAt: number;
}

interface SharedPayload {
  /** 전체(관리자)면 소유 테넌트별 표, 아니면 한 테넌트의 날짜별 표. */
  scope: "all" | "tenant";
  available: boolean;
  tenant: string | null;
  collection: string;
  days: number;
  rows: ShareStatsRow[];
  tenants: ShareTenantSummary[] | null;
  /** 전체 뷰에서만: 소유 테넌트별 날짜 행(추가 읽기 0 · 테넌트별 추이용 v0.2.18). */
  tenantRows?: Array<ShareStatsRow & { tenant: string }> | null;
  totals: {
    calls: number;
    success: number;
    failed: number;
    blocked: number;
    attempts: number;
    fallbacks: number;
    callers: number;
    callersCapped: boolean;
  };
  read: {
    scanned: number;
    truncated: boolean;
    readCap: number;
    cached: boolean;
    ageMs: number;
    ttlSeconds: number;
  };
  note: string;
}

interface StatsPayload {
  scope: "all" | "self" | "tenant";
  tenant: string | null;
  selfActor: string;
  /** 관리자 여부 — 정리 버튼 표시용(권한은 서버가 다시 확인한다). */
  isAdmin?: boolean;
  days: number;
  daysOptions?: number[];
  /** 성공률·폴백률 배지(0~100, 계산 불가면 null). */
  rates?: { successRate: number | null; fallbackRate: number | null; blockRate: number | null };
  rows: StatsRow[];
  tenants: TenantSummary[] | null;
  totals: {
    calls: number;
    success: number;
    failed: number;
    blocked: number;
    attempts: number;
    fallbacks: number;
  };
  read: {
    available: boolean;
    scanned: number;
    truncated: boolean;
    readCap: number;
    cached: boolean;
    ageMs: number;
    ttlSeconds: number;
  };
  /** 내가 빌려준 키로 들어온 공유 호출(소유자 관점). 전체 뷰는 null. */
  shared: SharedPayload | null;
  sharedNote: string | null;
  flush: {
    collection: string;
    enabled: boolean;
    eventsPerFlush: number;
    intervalSeconds: number;
    maxWritesPerHour: number;
    readCap: number;
    sharedReadCap?: number;
    maxDays?: number;
  };
  /** 보관 정책(일별 통계 TTL). */
  retention?: {
    days: number;
    minDays: number;
    maxDays: number;
    pruneApi: string;
    /** 자동 정리 토큰(v0.2.19) — 설정 여부만 내려온다(토큰 값 없음). */
    automation?: { enabled: boolean; envVar: string; header: string; minTokenLength: number };
  };
  note: string;
}

interface PruneResult {
  ok: boolean;
  dryRun: boolean;
  /** 이 실행을 인증한 경로(v0.2.19) — 관리자 세션 또는 자동 정리 토큰. */
  via?: "session" | "automation";
  retention: { days: number; cutoffDayKey: string; today: string };
  limits: { scanCap: number; deleteCap: number };
  collections: Array<{
    collection: string;
    scanned: number;
    candidates: number;
    selected: number;
    deleted: number;
    failed: number;
    skipped: number;
    truncated: boolean;
    order: "dayKey" | "id";
    oldestDayKey: string | null;
    newestDayKey: string | null;
    error: string | null;
  }>;
  totals: { candidates: number; selected: number; deleted: number; failed: number; more: boolean; available: boolean };
  message: string;
  note: string;
}

function stamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Date(ms).toISOString().slice(5, 16).replace("T", " ");
}

const DAY_CHOICES = [1, 7, 14, 30];

function rate(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value}%` : "—";
}

/**
 * 프록시 호출 요약(`proxyStatsDaily`) — 인스턴스가 바뀌어도 남는 일별 카운터.
 * 읽기 상한·캐시로 무료 읽기 한도를 지키고, 출처(몇 초 전 결과·읽은 문서 수)를 숨기지 않는다.
 * v0.2.16: 조회 기간(1·7·14·30일) 전환, 성공률·폴백률 배지, 관리자용 보관 정리(미리보기 → 실행).
 * v0.2.17: 일별 `rows[]` 로 그리는 순수 SVG 스파크라인 + 전일 대비 증감 배지(백로그 #29).
 * v0.2.18: 접을 수 있는 접근성 요약 표(백로그 #32) · 관리자 전체 뷰 테넌트별 추이 선택(백로그 #33).
 * v0.2.19: 자동 정리 토큰 설정 여부 안내(백로그 #30) · 자동 토큰 실행 결과 표시.
 */
export function ProxyStatsPanel() {
  const [data, setData] = useState<StatsPayload | null>(null);
  const [days, setDays] = useState(7);
  /** 관리자 전체 뷰에서 추이를 다시 그릴 테넌트(빈 문자열 = 전체 합산). 추가 조회 없이 행만 거른다. */
  const [trendTenant, setTrendTenant] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prune, setPrune] = useState<PruneResult | null>(null);
  const [pruneBusy, setPruneBusy] = useState(false);
  const [pruneError, setPruneError] = useState<string | null>(null);

  const load = useCallback(async (windowDays: number, fresh = false) => {
    setBusy(true);
    try {
      const response = await fetch(`/api/v1/proxy/stats?days=${windowDays}${fresh ? "&fresh=1" : ""}`, {
        cache: "no-store",
      });
      if (!response.ok) {
        setError("호출 요약을 불러오지 못했습니다.");
        setData(null);
        return;
      }
      setData((await response.json()) as StatsPayload);
      setError(null);
    } catch {
      setError("호출 요약을 불러오지 못했습니다.");
      setData(null);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(days);
  }, [load, days]);

  /** 보관 정리 — 1단계는 미리보기(dryRun), 2단계는 실제 삭제. */
  const runPrune = useCallback(
    async (dryRun: boolean) => {
      setPruneBusy(true);
      setPruneError(null);
      try {
        const response = await fetch("/api/v1/proxy/stats/prune", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ dryRun }),
          cache: "no-store",
        });
        if (!response.ok) {
          const detail = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
          setPruneError(detail?.error?.message ?? "정리를 실행하지 못했습니다.");
          setPrune(null);
          return;
        }
        const payload = (await response.json()) as PruneResult;
        setPrune(payload);
        if (!dryRun) await load(days, true);
      } catch {
        setPruneError("정리를 실행하지 못했습니다.");
        setPrune(null);
      } finally {
        setPruneBusy(false);
      }
    },
    [days, load],
  );

  const totals = data?.totals;
  const rows = data?.rows ?? [];
  // 관리자 전체 뷰 테넌트 선택지 — 실행자 통계·공유 통계의 테넌트를 중복 없이 합친다.
  const tenantOptions = data && data.scope === "all" ? collectTrendTenants(data.tenants ?? [], data.shared?.tenants ?? []) : [];
  const activeTenant = trendTenant && tenantOptions.includes(trendTenant) ? trendTenant : "";
  const trendRows = activeTenant ? filterTrendRowsByTenant(rows, activeTenant) : rows;
  const sharedAllRows =
    data?.shared?.scope === "all"
      ? filterTrendRowsByTenant(data.shared.tenantRows ?? [], activeTenant || null)
      : [];
  const executorTrendTitle =
    data?.scope === "all"
      ? activeTenant
        ? `최근 ${data.days}일 추이 · ${activeTenant}`
        : `최근 ${data.days}일 추이 (전체 테넌트 합산)`
      : data
        ? `최근 ${data.days}일 추이`
        : "";

  return (
    <section className="mt-8 overflow-hidden rounded-3xl border border-line bg-panel" data-testid="proxy-stats">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-panel-2/60 px-6 py-4">
        <div className="flex items-center gap-3">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-ink/5 dark:bg-white/5">
            <Activity className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-semibold">프록시 호출 요약</h2>
            <p className="text-[11px] text-muted">
              호출 결과를 테넌트×날짜로 모아 둡니다(기간 선택). 인스턴스가 바뀌거나 재시작해도 남습니다.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {totals ? (
            <span className="mono inline-flex flex-wrap items-center gap-2 rounded-full border border-line px-2.5 py-1 text-[10px] uppercase tracking-wider">
              <span>호출 {totals.calls}</span>
              <span className="text-accent">성공 {totals.success}</span>
              <span className="text-warn">실패 {totals.failed}</span>
              <span className="text-muted">차단 {totals.blocked}</span>
            </span>
          ) : null}
          <span
            className="mono inline-flex items-center gap-2 rounded-full border border-accent/40 bg-accent/5 px-2.5 py-1 text-[10px]"
            data-testid="proxy-stats-rates"
            title="성공률 = 성공/호출 · 폴백률 = 다음 후보로 넘어간 시도/시도한 슬롯 수"
          >
            <span>
              성공률 <span className="text-accent">{rate(data?.rates?.successRate)}</span>
            </span>
            <span className="text-muted">·</span>
            <span>
              폴백률 <span className="text-warn">{rate(data?.rates?.fallbackRate)}</span>
            </span>
          </span>
          <span className="inline-flex items-center gap-1 rounded-lg border border-line px-1 py-0.5" data-testid="proxy-stats-days">
            {DAY_CHOICES.map((choice) => (
              <button
                className={`rounded-md px-2 py-0.5 text-[10px] ${
                  days === choice ? "bg-accent/15 font-semibold text-accent" : "text-muted hover:text-ink"
                }`}
                disabled={busy}
                key={choice}
                onClick={() => setDays(choice)}
                type="button"
              >
                {choice === 1 ? "오늘" : `${choice}일`}
              </button>
            ))}
          </span>
          <button
            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] hover:border-accent/50 disabled:opacity-50"
            disabled={busy}
            onClick={() => void load(days, true)}
            type="button"
          >
            <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
            새로고침
          </button>
        </div>
      </div>

      <div className="px-6 py-4">
        {data && data.scope === "all" && tenantOptions.length > 0 ? (
          <div
            className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted"
            data-testid="proxy-stats-trend-tenant-bar"
          >
            <label className="inline-flex items-center gap-1.5" htmlFor="proxy-stats-trend-tenant">
              <span>테넌트별 추이</span>
              <select
                className="rounded-lg border border-line bg-panel px-2 py-0.5 text-[10px] text-ink"
                data-testid="proxy-stats-trend-tenant"
                id="proxy-stats-trend-tenant"
                onChange={(event) => setTrendTenant(event.target.value)}
                value={activeTenant}
              >
                <option value="">전체 테넌트 합산</option>
                {tenantOptions.map((tenant) => (
                  <option key={tenant} value={tenant}>
                    {tenant}
                  </option>
                ))}
              </select>
            </label>
            <span>이미 읽은 범위의 행만 걸러 다시 그립니다(추가 저장소 읽기 없음).</span>
          </div>
        ) : null}
        {data && trendRows.length > 0 ? (
          <ProxyStatsTrend
            days={data.days}
            metrics={["calls", "successRate", "latencyMsAvg"]}
            rows={trendRows}
            summaryMetrics={["calls", "successRate", "latencyMsAvg", "fallbackRate"]}
            testId="proxy-stats-trend"
            title={executorTrendTitle}
          />
        ) : null}
        {error ? (
          <p className="text-[11px] text-warn">{error}</p>
        ) : !data ? (
          <p className="text-[11px] text-muted">불러오는 중…</p>
        ) : data.scope === "all" ? (
          (data.tenants ?? []).length === 0 ? (
            <p className="text-[11px] text-muted">
              아직 저장된 호출 요약이 없습니다. 슬롯을 만들고 프록시를 한 번 호출하면 이 자리에 나타납니다.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-left text-[11px]" data-testid="proxy-stats-tenant-table">
                <thead className="text-[10px] uppercase tracking-wider text-muted">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">테넌트</th>
                    <th className="py-1.5 pr-3 font-medium">호출</th>
                    <th className="py-1.5 pr-3 font-medium">성공</th>
                    <th className="py-1.5 pr-3 font-medium">실패</th>
                    <th className="py-1.5 pr-3 font-medium">차단</th>
                    <th className="py-1.5 pr-3 font-medium">기록일</th>
                    <th className="py-1.5 font-medium">갱신</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.tenants ?? []).map((tenant) => (
                    <tr className="border-t border-line/70" key={tenant.tenant}>
                      <td className="mono py-1.5 pr-3">{tenant.tenant}</td>
                      <td className="mono py-1.5 pr-3">{tenant.calls}</td>
                      <td className="mono py-1.5 pr-3 text-accent">{tenant.success}</td>
                      <td className="mono py-1.5 pr-3 text-warn">{tenant.failed}</td>
                      <td className="mono py-1.5 pr-3 text-muted">{tenant.blocked}</td>
                      <td className="mono py-1.5 pr-3 text-muted">{tenant.days}일</td>
                      <td className="mono py-1.5 text-muted">{stamp(tenant.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : rows.length === 0 ? (
          <p className="text-[11px] text-muted">
            아직 저장된 호출 요약이 없습니다. 프록시를 한 번 호출하면 오늘 날짜로 기록됩니다.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-[11px]" data-testid="proxy-stats-day-table">
              <thead className="text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="py-1.5 pr-3 font-medium">날짜</th>
                  <th className="py-1.5 pr-3 font-medium">호출</th>
                  <th className="py-1.5 pr-3 font-medium">성공/실패/차단</th>
                  <th className="py-1.5 pr-3 font-medium">시도</th>
                  <th className="py-1.5 pr-3 font-medium">폴백</th>
                  <th className="py-1.5 pr-3 font-medium">지연 평균/최대</th>
                  <th className="py-1.5 pr-3 font-medium">마지막</th>
                  <th className="py-1.5 font-medium">갱신</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr className="border-t border-line/70" key={`${row.tenant}_${row.dayKey}`}>
                    <td className="mono py-1.5 pr-3">{row.dayKey.slice(5)}</td>
                    <td className="mono py-1.5 pr-3">{row.calls}</td>
                    <td className="mono py-1.5 pr-3">
                      <span className="text-accent">{row.success}</span>
                      <span className="text-muted">/</span>
                      <span className="text-warn">{row.failed}</span>
                      <span className="text-muted">/</span>
                      <span className="text-muted">{row.blocked}</span>
                    </td>
                    <td className="mono py-1.5 pr-3">{row.attempts}</td>
                    <td className="mono py-1.5 pr-3">{row.fallbacks}</td>
                    <td className="mono py-1.5 pr-3">
                      {row.latencyMsAvg}ms / {row.latencyMsMax}ms
                    </td>
                    <td className="mono py-1.5 pr-3 text-muted">
                      {row.lastCode ?? row.lastProvider ?? "—"}
                    </td>
                    <td className="mono py-1.5 text-muted">{stamp(row.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {data && data.shared ? (
          <div className="mt-4 rounded-2xl border border-line bg-panel-2/50 px-3 py-3" data-testid="proxy-share-stats">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] font-medium">
                {data.shared.scope === "all" ? "공유 호출 (소유 테넌트별)" : "내 키로 들어온 공유 호출"}
              </p>
              {data.shared.totals.calls > 0 ? (
                <span className="mono text-[10px] text-muted">
                  호출 {data.shared.totals.calls} · 성공 {data.shared.totals.success} · 실패{" "}
                  {data.shared.totals.failed} · 차단 {data.shared.totals.blocked} · 호출자{" "}
                  {data.shared.totals.callers}
                  {data.shared.totals.callersCapped ? "+" : ""}
                </span>
              ) : null}
            </div>
            {!data.shared.available ? (
              <p className="mt-1 text-[10px] text-muted">공유 호출 요약을 읽지 못했습니다.</p>
            ) : data.shared.scope === "all" ? (
              (data.shared.tenants ?? []).length === 0 ? (
                <p className="mt-1 text-[10px] text-muted">
                  아직 소유자 기준 공유 호출 기록이 없습니다. 초대 코드로 호출이 들어오면 소유 테넌트별로 쌓입니다.
                </p>
              ) : (
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full min-w-[680px] text-left text-[11px]" data-testid="proxy-share-tenant-table">
                    <thead className="text-[10px] uppercase tracking-wider text-muted">
                      <tr>
                        <th className="py-1.5 pr-3 font-medium">소유 테넌트</th>
                        <th className="py-1.5 pr-3 font-medium">호출</th>
                        <th className="py-1.5 pr-3 font-medium">성공/실패/차단</th>
                        <th className="py-1.5 pr-3 font-medium">호출자</th>
                        <th className="py-1.5 pr-3 font-medium">지연 평균/최대</th>
                        <th className="py-1.5 pr-3 font-medium">기록일</th>
                        <th className="py-1.5 font-medium">갱신</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(data.shared.tenants ?? []).map((tenant) => (
                        <tr className="border-t border-line/70" key={`share_${tenant.tenant}`}>
                          <td className="mono py-1.5 pr-3">{tenant.tenant}</td>
                          <td className="mono py-1.5 pr-3">{tenant.calls}</td>
                          <td className="mono py-1.5 pr-3">
                            <span className="text-accent">{tenant.success}</span>
                            <span className="text-muted">/</span>
                            <span className="text-warn">{tenant.failed}</span>
                            <span className="text-muted">/</span>
                            <span className="text-muted">{tenant.blocked}</span>
                          </td>
                          <td className="mono py-1.5 pr-3">
                            {tenant.callers}
                            {tenant.callersCapped ? "+" : ""}
                          </td>
                          <td className="mono py-1.5 pr-3">
                            {tenant.latencyMsAvg}ms / {tenant.latencyMsMax}ms
                          </td>
                          <td className="mono py-1.5 pr-3 text-muted">{tenant.days}일</td>
                          <td className="mono py-1.5 text-muted">{stamp(tenant.updatedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : data.shared.rows.length === 0 ? (
              <p className="mt-1 text-[10px] text-muted">
                아직 내 공유 키로 들어온 호출이 없습니다. 초대 코드로 다른 사용자가 호출하면 날짜별로 쌓입니다.
              </p>
            ) : (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-[11px]" data-testid="proxy-share-stats-day-table">
                  <thead className="text-[10px] uppercase tracking-wider text-muted">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">날짜</th>
                      <th className="py-1.5 pr-3 font-medium">호출</th>
                      <th className="py-1.5 pr-3 font-medium">성공/실패/차단</th>
                      <th className="py-1.5 pr-3 font-medium">호출자</th>
                      <th className="py-1.5 pr-3 font-medium">지연 평균/최대</th>
                      <th className="py-1.5 font-medium">마지막</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.shared.rows.map((row) => (
                      <tr className="border-t border-line/70" key={`share_${row.dayKey}`}>
                        <td className="mono py-1.5 pr-3">{row.dayKey.slice(5)}</td>
                        <td className="mono py-1.5 pr-3">{row.calls}</td>
                        <td className="mono py-1.5 pr-3">
                          <span className="text-accent">{row.success}</span>
                          <span className="text-muted">/</span>
                          <span className="text-warn">{row.failed}</span>
                          <span className="text-muted">/</span>
                          <span className="text-muted">{row.blocked}</span>
                        </td>
                        <td className="mono py-1.5 pr-3">{row.callers}</td>
                        <td className="mono py-1.5 pr-3">
                          {row.latencyMsAvg}ms / {row.latencyMsMax}ms
                        </td>
                        <td className="mono py-1.5 text-muted">
                          {row.lastCode ?? row.lastProvider ?? "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {data.shared.scope === "tenant" && data.shared.rows.length > 0 ? (
              <ProxyStatsTrend
                days={data.shared.days}
                metrics={["calls", "successRate"]}
                rows={data.shared.rows}
                testId="proxy-share-trend"
                title="공유 호출 추이 (내 키로 들어온 호출)"
              />
            ) : data.shared.scope === "all" && sharedAllRows.length > 0 ? (
              <ProxyStatsTrend
                days={data.shared.days}
                metrics={["calls", "successRate"]}
                rows={sharedAllRows}
                testId="proxy-share-trend"
                title={activeTenant ? `공유 호출 추이 · ${activeTenant}` : "공유 호출 추이 (전체 소유 테넌트 합산)"}
              />
            ) : data.shared.scope === "all" && activeTenant ? (
              <p className="mt-2 text-[10px] text-muted" data-testid="proxy-share-trend-none">
                선택한 테넌트({activeTenant})의 공유 호출 일별 기록이 이 기간에 없습니다.
              </p>
            ) : null}
            <p className="mt-1.5 text-[10px] text-muted">
              {data.shared.note}
              {data.shared.read.cached ? ` · ${Math.round(data.shared.read.ageMs / 1000)}초 전 결과` : ""}
              {data.shared.read.truncated ? " · 읽기 상한 도달(일부 테넌트가 빠질 수 있음)" : ""}
            </p>
          </div>
        ) : null}

        {data?.isAdmin ? (
          <div className="mt-4 rounded-2xl border border-line border-dashed px-3 py-3" data-testid="proxy-stats-prune">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] font-medium">
                {data.retention?.days ?? 30}일 지난 일별 통계 정리
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] hover:border-warn/50 disabled:opacity-50"
                  data-testid="proxy-stats-prune-preview"
                  disabled={pruneBusy}
                  onClick={() => void runPrune(true)}
                  type="button"
                >
                  <Trash2 className={`h-3 w-3 ${pruneBusy ? "animate-pulse" : ""}`} />
                  {pruneBusy ? "확인하는 중…" : "어떤 문서가 지워질지 보기"}
                </button>
                {prune && prune.dryRun && prune.totals.candidates > 0 ? (
                  <button
                    className="inline-flex items-center gap-1.5 rounded-lg border border-warn/60 bg-warn/10 px-2.5 py-1 text-[11px] font-semibold text-warn hover:bg-warn/20 disabled:opacity-50"
                    data-testid="proxy-stats-prune-run"
                    disabled={pruneBusy}
                    onClick={() => void runPrune(false)}
                    type="button"
                  >
                    {prune.totals.candidates}건 지우기
                  </button>
                ) : null}
              </div>
            </div>
            {pruneError ? <p className="mt-1 text-[10px] text-warn">{pruneError}</p> : null}
            <p className="mt-1 text-[10px] text-muted" data-testid="proxy-stats-prune-automation">
              {data.retention?.automation?.enabled
                ? `자동 정리 토큰 설정됨(${data.retention.automation.envVar}) — 외부 스케줄러가 Authorization: Bearer 또는 ${data.retention.automation.header} 헤더로 POST /api/v1/proxy/stats/prune 을 호출할 수 있습니다.`
                : `자동 정리 토큰 미설정 — ${data.retention?.automation?.envVar ?? "BYOK_STATS_PRUNE_TOKEN"}(${data.retention?.automation?.minTokenLength ?? 24}자 이상)을 설정하면 외부 스케줄러가 토큰으로 정리할 수 있습니다.`}
            </p>
            {prune ? (
              <div className="mt-1.5 space-y-0.5 text-[10px] text-muted" data-testid="proxy-stats-prune-result">
                <p>
                  {prune.dryRun ? "미리보기" : "실행 결과"}
                  {prune.via === "automation" ? " · 자동 토큰" : ""} · 보관 {prune.retention.days}일 · 기준일{" "}
                  {prune.retention.cutoffDayKey} 이전 문서
                  {prune.totals.available ? "" : " · 저장소 일부 읽기 실패"}
                </p>
                <p>
                  {prune.collections.map((row) => (
                    <span className="mono mr-3 inline-block" key={row.collection}>
                      {row.collection}: 스캔 {row.scanned} · 후보 {row.candidates} · 삭제 {row.deleted}
                      {row.failed > 0 ? ` · 실패 ${row.failed}` : ""}
                      {row.truncated ? " · 더 있음" : ""}
                      {row.error ? ` · 오류: ${row.error}` : ""}
                    </span>
                  ))}
                </p>
                <p>{prune.message}</p>
                <p className="text-[10px]">{prune.note}</p>
              </div>
            ) : null}
          </div>
        ) : null}

        {data ? (
          <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] leading-relaxed text-muted">
            <span>
              {data.scope === "all"
                ? "관리자 전체 뷰"
                : data.scope === "self"
                  ? `내 테넌트 ${data.selfActor}`
                  : `테넌트 ${data.tenant ?? "—"}`}{" "}
              · 최근 {data.days}일 · 읽은 문서 {data.read.scanned}건
              {data.read.truncated ? " (읽기 상한 도달 — 일부 테넌트가 빠질 수 있음)" : ""}
              {data.read.cached ? ` · ${Math.round(data.read.ageMs / 1000)}초 전 결과` : " · 방금 읽음"}
            </span>
            <span>
              저장: 호출 {data.flush.eventsPerFlush}건 또는 {data.flush.intervalSeconds}초마다 1쓰기 · 인스턴스당
              시간 {data.flush.maxWritesPerHour}회 상한 · 보관 {data.retention?.days ?? 30}일
              {data.flush.enabled ? "" : " (현재 기록 꺼짐)"}
            </span>
            <span className="text-[10px]">{data.read.available ? data.note : "저장소 조회 실패"}</span>
          </p>
        ) : (
          <p className="mt-2 flex items-center gap-1.5 text-[10px] text-muted">
            <CircleAlert className="h-3 w-3" /> 요약은 부가 정보입니다. 저장이 실패해도 호출 응답은 그대로 나갑니다.
          </p>
        )}
      </div>
    </section>
  );
}
