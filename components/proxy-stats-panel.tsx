"use client";

import { Activity, CircleAlert, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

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
  days: number;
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
  };
  note: string;
}

function stamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Date(ms).toISOString().slice(5, 16).replace("T", " ");
}

/**
 * 프록시 호출 요약(`proxyStatsDaily`) — 인스턴스가 바뀌어도 남는 일별 카운터.
 * 읽기 상한·캐시로 무료 읽기 한도를 지키고, 출처(몇 초 전 결과·읽은 문서 수)를 숨기지 않는다.
 */
export function ProxyStatsPanel() {
  const [data, setData] = useState<StatsPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (fresh = false) => {
    setBusy(true);
    try {
      const response = await fetch(`/api/v1/proxy/stats?days=7${fresh ? "&fresh=1" : ""}`, {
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
    void load();
  }, [load]);

  const totals = data?.totals;
  const rows = data?.rows ?? [];

  return (
    <section className="mt-8 overflow-hidden rounded-3xl border border-line bg-panel" data-testid="proxy-stats">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-panel-2/60 px-6 py-4">
        <div className="flex items-center gap-3">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-ink/5 dark:bg-white/5">
            <Activity className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-semibold">오늘의 프록시 요약</h2>
            <p className="text-[11px] text-muted">
              호출 결과를 테넌트×날짜로 모아 둡니다. 인스턴스가 바뀌거나 재시작해도 남습니다.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {totals ? (
            <span className="mono inline-flex items-center gap-2 rounded-full border border-line px-2.5 py-1 text-[10px] uppercase tracking-wider">
              <span>호출 {totals.calls}</span>
              <span className="text-accent">성공 {totals.success}</span>
              <span className="text-warn">실패 {totals.failed}</span>
              <span className="text-muted">차단 {totals.blocked}</span>
            </span>
          ) : null}
          <button
            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] hover:border-accent/50 disabled:opacity-50"
            disabled={busy}
            onClick={() => void load(true)}
            type="button"
          >
            <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
            새로고침
          </button>
        </div>
      </div>

      <div className="px-6 py-4">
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
            <p className="mt-1.5 text-[10px] text-muted">
              {data.shared.note}
              {data.shared.read.cached ? ` · ${Math.round(data.shared.read.ageMs / 1000)}초 전 결과` : ""}
              {data.shared.read.truncated ? " · 읽기 상한 도달(일부 테넌트가 빠질 수 있음)" : ""}
            </p>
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
              시간 {data.flush.maxWritesPerHour}회 상한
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
