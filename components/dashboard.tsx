"use client";

import {
  Activity,
  ArrowRight,
  Boxes,
  CircleAlert,
  CircleCheck,
  Clock,
  Database,
  Gauge,
  KeyRound,
  Layers,
  LoaderCircle,
  Lock,
  LogOut,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { AddSlotForm } from "@/components/add-slot-form";
import { LoginGate } from "@/components/login-gate";
import { ProxyStatsPanel } from "@/components/proxy-stats-panel";
import { formatNumber, formatPercent, providerName } from "@/components/provider-ui";
import { Simulator } from "@/components/simulator";
import { SlotCard } from "@/components/slot-card";
import type { AuditEntry, PublicSlot } from "@/src/lib/types";

interface SlotsPayload {
  slots: PublicSlot[];
  mode: "demo" | "live";
  storage: "memory" | "firestore";
  serverTime: string;
}

interface HealthPayload {
  mode: "demo" | "live";
  demoReason: string | null;
  kek: { source: string; idPrefix: string; algorithm: string };
  storage: { kind: string };
  slots: { total: number; healthy: number; cooldown: number; paused: number; exhausted: number };
  guards: {
    ssrfAllowlist: boolean;
    maxBodyBytes: number;
    maxSlots: number;
    cooldown: string;
    caps: string;
  };
}

interface PersistedAuditViewPayload {
  available: boolean;
  tenant: string;
  entries: AuditEntry[];
  kept: number;
  total: number;
  selfValid: boolean;
  invalidSeq: number[];
}

interface PersistedAuditAllPayload {
  available: boolean;
  tenants: Array<{
    tenant: string;
    kept: number;
    total: number;
    selfValid: boolean;
    invalidSeq: number[];
    updatedAt: number;
    latest: AuditEntry | null;
  }>;
  scanned: number;
  truncated: boolean;
  readCap: number;
  cached: boolean;
  ageMs: number;
}

interface AuditPayload {
  entries: AuditEntry[];
  total: number;
  matched: number;
  scope: "all" | "self" | "tenant";
  actor: string | null;
  selfActor: string;
  tenants: Array<{ actor: string; count: number; firstSeq: number; lastSeq: number }> | null;
  chain: { valid: boolean; checked: number; scope?: string };
  persisted: PersistedAuditViewPayload | null;
  /** 관리자가 owner=all 로 부를 때의 전 테넌트 요약(읽기 상한·30초 캐시). */
  persistedAll: PersistedAuditAllPayload | null;
  persistedHow?: string;
  persistedAllNote?: string;
}

interface SessionPayload {
  kind: "admin" | "user" | null;
  authenticated: boolean;
  locked: boolean;
  demoMode: boolean;
  ttlSeconds: number;
  secretSource: string;
  recommendSessionSecret: boolean;
  expiresAt: string | null;
}

const AUDIT_LABEL: Record<string, string> = {
  "slot.created": "슬롯 등록",
  "slot.kill": "킬 스위치 ON",
  "slot.resume": "킬 스위치 OFF",
  "slot.cooldown.reset": "쿨다운 해제",
  "slot.deleted": "슬롯 삭제",
  "proxy.request": "프록시 요청",
  "proxy.attempt": "시도",
  "proxy.fallback": "폴백",
  "proxy.success": "성공",
  "proxy.failed": "실패",
  "proxy.blocked": "차단",
  "proxy.ssrf_blocked": "SSRF 차단",
  "proxy.ratelimit": "한도 신호",
  "stats.prune": "통계 정리",
};

export function Dashboard() {
  const [slots, setSlots] = useState<PublicSlot[]>([]);
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [audit, setAudit] = useState<AuditPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [session, setSession] = useState<SessionPayload | null>(null);
  /** 감사 필터: "all"(관리자 전체·사용자는 서버가 본인으로 좁힘) · "me" · 테넌트 라벨 */
  const [auditOwner, setAuditOwner] = useState<string>("all");
  const [auditTick, setAuditTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const [slotsResponse, healthResponse] = await Promise.all([
        fetch("/api/slots", { cache: "no-store" }),
        fetch("/api/health", { cache: "no-store" }),
      ]);
      if (slotsResponse.status === 401) {
        setSession((current) => (current ? { ...current, authenticated: false } : current));
        setLoading(false);
        return;
      }
      if (!slotsResponse.ok || !healthResponse.ok) throw new Error("상태를 불러오지 못했습니다.");
      const slotsData = (await slotsResponse.json()) as SlotsPayload;
      const healthData = (await healthResponse.json()) as HealthPayload;
      setSlots(slotsData.slots);
      setHealth(healthData);
      setAuditTick((tick) => tick + 1);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "알 수 없는 오류");
    } finally {
      setLoading(false);
    }
  }, []);

  // 감사 로그는 필터가 바뀌거나 새 항목이 생길 때만 따로 불러온다.
  useEffect(() => {
    if (!session?.authenticated) return;
    let cancelled = false;
    const params = new URLSearchParams({ limit: "12", persisted: "1" });
    if (auditOwner !== "all") params.set("owner", auditOwner);
    void (async () => {
      try {
        const response = await fetch(`/api/v1/audit?${params.toString()}`, { cache: "no-store" });
        if (!response.ok) {
          if (!cancelled) setAudit(null);
          return;
        }
        const data = (await response.json()) as AuditPayload;
        if (!cancelled) setAudit(data);
      } catch {
        if (!cancelled) setAudit(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [auditOwner, auditTick, session]);

  const bootstrap = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store" });
      if (!response.ok) throw new Error("세션 상태를 확인하지 못했습니다.");
      const data = (await response.json()) as SessionPayload;
      setSession(data);
      if (data.locked && !data.authenticated) {
        setLoading(false);
        return;
      }
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "알 수 없는 오류");
      setLoading(false);
    }
  }, [load]);

  const handleAuthenticated = useCallback(async () => {
    const response = await fetch("/api/auth/session", { cache: "no-store" });
    if (response.ok) setSession((await response.json()) as SessionPayload);
    setAuditOwner("all");
    setLoading(true);
    await load();
  }, [load]);

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
    setSlots([]);
    setAudit(null);
    setAuditOwner("all");
    setSession((current) => (current ? { ...current, authenticated: false, expiresAt: null } : current));
  }

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const stats = useMemo(() => {
    const total = slots.length;
    const remaining = total > 0 ? slots.reduce((sum, slot) => sum + slot.remainingRatio, 0) / total : 0;
    const attention = slots.filter((slot) => slot.health !== "healthy").length;
    const calls = slots.reduce((sum, slot) => sum + slot.usage.dayCalls, 0);
    return { total, remaining, attention, calls };
  }, [slots]);

  // 히어로 미리보기는 실제 라우팅 우선순위와 같은 규칙으로 정렬한다.
  const routingPreview = useMemo(
    () =>
      slots
        .filter((slot) => slot.health === "healthy")
        .slice()
        .sort((a, b) => {
          if (a.tier !== b.tier) return a.tier === "personal" ? -1 : 1;
          return b.remainingRatio - a.remainingRatio;
        })
        .slice(0, 4),
    [slots],
  );

  async function mutate(path: string, method: string, body?: unknown) {
    const response = await fetch(path, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) {
      setSession((current) => (current ? { ...current, authenticated: false } : current));
      throw new Error("세션이 만료되었습니다. 다시 로그인해 주세요.");
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(data?.error?.message ?? "요청이 실패했습니다.");
    }
  }

  async function runSlotAction(slot: PublicSlot, action: "toggle" | "cooldown" | "delete") {
    if (action === "delete" && !window.confirm(`'${slot.label}' 슬롯을 삭제할까요? 저장된 암호문도 함께 폐기됩니다.`)) {
      return;
    }
    setBusyId(slot.id);
    setError(null);
    try {
      if (action === "toggle") {
        await mutate(`/api/slots/${slot.id}`, "PATCH", { enabled: !slot.enabled });
      } else if (action === "cooldown") {
        await mutate(`/api/slots/${slot.id}/cooldown`, "DELETE");
      } else {
        await mutate(`/api/slots/${slot.id}`, "DELETE");
      }
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "요청 실패");
    } finally {
      setBusyId(null);
    }
  }

  const mode = health?.mode ?? "demo";

  if (!session) {
    return (
      <div className="mx-auto max-w-6xl px-5 pb-10 pt-8">
        <div className="flex items-center justify-center gap-2 rounded-3xl border border-line bg-panel px-6 py-16 text-sm text-muted">
          <LoaderCircle className="h-4 w-4 animate-spin" />
          {error ?? "세션 상태를 확인하는 중…"}
        </div>
      </div>
    );
  }

  if (session.locked && !session.authenticated) {
    return (
      <LoginGate
        onSuccess={() => void handleAuthenticated()}
        secretSource={session.secretSource}
        ttlSeconds={session.ttlSeconds}
      />
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-5 pb-10 pt-8">
      {!session.locked ? (
        <div className="mb-5 flex items-start gap-2.5 rounded-2xl border border-warn/30 bg-warn-soft px-4 py-3 text-xs text-warn">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">인증 미설정(로컬 데모 모드)</p>
            <p className="mt-0.5 leading-relaxed">
              <span className="mono">BYOK_ADMIN_PASSWORD</span> 가 없어 누구나 이 화면과 보호 API 에 접근할 수
              있습니다. 공개 배포 전 반드시 설정하세요. 설정하면 관리자 세션 없이는 슬롯·프록시·감사 API 가 401 을
              반환합니다.
            </p>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="mb-5 flex items-center gap-2 rounded-xl border border-bad/30 bg-bad-soft px-4 py-3 text-xs text-bad">
          <CircleAlert className="h-4 w-4" />
          {error}
        </div>
      ) : null}

      {/* Hero */}
      <section className="relative overflow-hidden rounded-3xl border border-line bg-panel">
        <div className="grid-backdrop pointer-events-none absolute inset-0" />
        <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 animate-drift rounded-full bg-emerald-400/20 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-32 left-1/3 h-72 w-72 rounded-full bg-cyan-400/10 blur-3xl" />

        <div className="relative grid gap-8 p-6 md:p-10 lg:grid-cols-[1.25fr_1fr]">
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-2.5 py-1 font-semibold text-accent">
                <ShieldCheck className="h-3.5 w-3.5" /> PHASE 1 · CORE MVP
              </span>
              <span className="mono rounded-full border border-line bg-panel-2 px-2.5 py-1 uppercase tracking-wider text-muted">
                {mode === "demo" ? "demo upstream" : "live upstream"}
              </span>
              <span className="mono inline-flex items-center gap-1.5 rounded-full border border-line bg-panel-2 px-2.5 py-1 text-muted">
                <Database className="h-3 w-3" /> {health?.storage.kind ?? "memory"}
              </span>
            </div>

            <h1 className="text-3xl font-bold leading-[1.18] tracking-tight md:text-[2.6rem]">
              키는 봉인하고,
              <br />
              한도는 <span className="bg-gradient-to-r from-emerald-500 to-cyan-500 bg-clip-text text-transparent">끝까지</span> 씁니다.
            </h1>
            <p className="max-w-xl text-sm leading-relaxed text-muted">
              내 API 키를 레코드별 DEK 로 2단 봉투 암호화해 보관하고, 남은 한도 비율에 따라 슬롯을 골라 호출합니다.
              429·5xx 가 나면 지수 백오프 쿨다운으로 빼고 다음 건강한 슬롯으로 자동 폴백합니다.
            </p>

            <div className="flex flex-wrap items-center gap-2.5">
              <a
                className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white shadow-[0_14px_30px_-16px_rgba(5,150,105,0.9)] transition hover:brightness-110"
                href="#simulator"
              >
                시뮬레이터로 확인 <ArrowRight className="h-4 w-4" />
              </a>
              <Link
                className="inline-flex items-center gap-2 rounded-xl border border-line bg-panel px-4 py-2.5 text-sm font-medium text-muted transition hover:text-ink"
                href="/architecture"
              >
                <Layers className="h-4 w-4" /> 아키텍처
              </Link>
              <Link
                className="inline-flex items-center gap-2 rounded-xl border border-line bg-panel px-4 py-2.5 text-sm font-medium text-muted transition hover:text-ink"
                href="/roadmap"
              >
                <Boxes className="h-4 w-4" /> 2층 로드맵
              </Link>
            </div>
          </div>

          {/* 미니 상태판 */}
          <div className="relative self-center rounded-2xl border border-line bg-panel-2/80 p-4 backdrop-blur">
            <div className="mb-3 flex items-center justify-between text-[11px] text-muted">
              <span className="inline-flex items-center gap-1.5 font-medium uppercase tracking-wider">
                <Activity className="h-3.5 w-3.5" /> routing order
              </span>
              <span className="mono">personal → pool</span>
            </div>
            <ol className="space-y-2">
              {routingPreview.map((slot, index) => (
                <li
                  className="flex items-center gap-2.5 rounded-xl border border-line bg-panel px-3 py-2"
                  key={slot.id}
                >
                  <span className="mono grid h-6 w-6 place-items-center rounded-md bg-panel-2 text-[10px] text-muted">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{slot.label}</p>
                    <p className="text-[10px] text-muted">{providerName(slot.providerId)}</p>
                  </div>
                  <div className="w-16">
                    <div className="h-1.5 overflow-hidden rounded-full bg-panel-2 ring-1 ring-inset ring-line">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-500"
                        style={{ width: `${Math.round(slot.remainingRatio * 100)}%` }}
                      />
                    </div>
                    <p className="mono mt-1 text-right text-[10px] text-muted">
                      {formatPercent(slot.remainingRatio)}
                    </p>
                  </div>
                </li>
              ))}
              {routingPreview.length === 0 ? (
                <li className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-xs text-muted">
                  {loading ? "불러오는 중…" : "지금 라우팅 가능한 슬롯이 없습니다."}
                </li>
              ) : null}
            </ol>
            <p className="mono mt-3 text-[10px] text-muted">
              chain {audit?.chain.valid ? "verified" : audit ? "broken" : "—"} · audit #{audit?.total ?? 0}
            </p>
          </div>
        </div>
      </section>

      {/* KPI */}
      <section className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Kpi
          icon={<KeyRound className="h-4 w-4" />}
          label="등록 슬롯"
          value={formatNumber(stats.total)}
          hint={`정상 ${health?.slots.healthy ?? 0} · 정지 ${health?.slots.paused ?? 0}`}
        />
        <Kpi
          icon={<Gauge className="h-4 w-4" />}
          label="평균 잔여 한도"
          value={formatPercent(stats.remaining)}
          hint="월 한도 대비 남은 비율"
        />
        <Kpi
          icon={<Clock className="h-4 w-4" />}
          label="조치 필요"
          value={formatNumber(stats.attention)}
          hint="쿨다운·한도 소진·상한 도달"
          tone={stats.attention > 0 ? "warn" : "default"}
        />
        <Kpi
          icon={<Lock className="h-4 w-4" />}
          label="감사 체인"
          value={audit?.chain.valid ? "무결" : audit ? "확인 필요" : "—"}
          hint={`${formatNumber(audit?.total ?? 0)}건 · 본문 미저장`}
          tone={audit ? (audit.chain.valid ? "ok" : "bad") : "default"}
        />
      </section>

      {/* Slots */}
      <section className="mt-8">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Zap className="h-4 w-4 text-accent" /> 내 슬롯
            </h2>
            <p className="mt-1 text-xs text-muted">
              잔여 비율이 높은 개인 슬롯부터 소진하고, 풀 슬롯은 가중치로 분배합니다.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {session.locked ? (
              <button
                className="inline-flex items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-xs font-medium text-muted transition hover:text-ink"
                onClick={() => void signOut()}
                type="button"
              >
                <LogOut className="h-3.5 w-3.5" /> 로그아웃
              </button>
            ) : null}
            <button
              className="inline-flex items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2 text-xs font-medium text-muted transition hover:text-ink disabled:opacity-60"
              disabled={loading}
              onClick={() => void load()}
              type="button"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> 새로고침
            </button>
          </div>
        </div>

        {slots.length === 0 && !loading ? (
          <div className="rounded-2xl border border-dashed border-line bg-panel px-6 py-12 text-center">
            <p className="text-sm font-medium">아직 슬롯이 없습니다.</p>
            <p className="mt-1 text-xs text-muted">아래에서 키를 등록하면 라우팅이 시작됩니다.</p>
            <a className="mt-4 inline-flex items-center gap-1.5 text-xs font-semibold text-accent" href="#add-slot">
              슬롯 추가로 이동 <ArrowRight className="h-3.5 w-3.5" />
            </a>
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {slots.map((slot) => (
              <SlotCard
                busy={busyId === slot.id}
                key={slot.id}
                now={now}
                onDelete={(target) => void runSlotAction(target, "delete")}
                onResetCooldown={(target) => void runSlotAction(target, "cooldown")}
                onToggle={(target) => void runSlotAction(target, "toggle")}
                slot={slot}
              />
            ))}
          </div>
        )}
      </section>

      {/* Simulator + Add */}
      <section className="mt-8 grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Simulator demo={mode === "demo"} onFinished={() => void load()} slots={slots} />
        <div className="space-y-4">
          <AddSlotForm onCreated={() => void load()} />
          <div className="rounded-3xl border border-line bg-panel p-5">
            <h3 className="mb-2 text-sm font-semibold">지금 상태</h3>
            <dl className="space-y-2 text-xs">
              <Row label="모드" value={mode === "demo" ? "데모 (모의 업스트림)" : "라이브"} />
              <Row label="저장소" value={health?.storage.kind === "firestore" ? "Firestore" : "인메모리"} />
              <Row label="인증" value={session.locked ? "관리자 세션" : "미설정(데모)"} />
              <Row label="KEK" value={`${health?.kek.source ?? "dev"} · ${health?.kek.idPrefix ?? "—"}`} mono />
              <Row label="SSRF" value={health?.guards.ssrfAllowlist ? "공식 호스트만" : "—"} />
              <Row label="쿨다운" value={health?.guards.cooldown ?? "—"} />
              <Row label="본문 상한" value={`${formatNumber(health?.guards.maxBodyBytes ?? 0)} bytes`} mono />
            </dl>
            {session.recommendSessionSecret ? (
              <p className="mt-3 rounded-lg border border-line bg-panel-2 p-2.5 text-[11px] leading-relaxed text-muted">
                세션 서명 키가 관리자 비밀번호에서 유도되고 있습니다. <span className="mono">BYOK_SESSION_SECRET</span>{" "}
                을 따로 두면 비밀번호를 바꿔도 세션 키를 분리할 수 있습니다.
              </p>
            ) : null}
            {mode === "demo" ? (
              <p className="mt-3 rounded-lg border border-line bg-panel-2 p-2.5 text-[11px] leading-relaxed text-muted">
                외부 호출 없이 동작합니다. 실제 provider 로 보내려면 <span className="mono">BYOK_LIVE_PROXY=1</span> 과{" "}
                <span className="mono">BYOK_MASTER_KEY</span> 를 설정하세요.
              </p>
            ) : null}
          </div>
        </div>
      </section>

      {/* Audit */}
      <section className="mt-8 overflow-hidden rounded-3xl border border-line bg-panel">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-panel-2/60 px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-ink/5 dark:bg-white/5">
              <ShieldCheck className="h-4 w-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">감사 로그</h2>
              <p className="text-[11px] text-muted">요청 본문은 해시만 남기고, 항목은 이전 해시를 이어 체인으로 묶습니다.</p>
            </div>
          </div>
          <span
            className={`mono inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] uppercase tracking-wider ${
              audit?.chain.valid
                ? "border-accent/30 bg-accent-soft text-accent"
                : "border-warn/30 bg-warn-soft text-warn"
            }`}
          >
            {audit?.chain.valid ? <CircleCheck className="h-3 w-3" /> : <CircleAlert className="h-3 w-3" />}
            chain {audit?.chain.valid ? "verified" : "unverified"}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-panel px-6 py-2.5 text-[11px] text-muted">
          <span>
            {audit?.scope === "self" ? (
              <>내 기록만 표시합니다(사용자는 본인 테넌트로 자동 한정).</>
            ) : audit?.scope === "tenant" ? (
              <>
                테넌트 <span className="mono text-ink">{audit.actor}</span> 관련 기록만 표시합니다.
              </>
            ) : (
              <>모든 테넌트 기록을 표시합니다(관리자).</>
            )}{" "}
            표시 <span className="mono text-ink">{audit?.entries.length ?? 0}</span>건
            {audit && audit.scope !== "all" ? (
              <> · 관련 <span className="mono text-ink">{audit.matched}</span>건</>
            ) : null}{" "}
            · 체인 검증은 전체{" "}
            <span className="mono text-ink">{audit?.chain.checked ?? 0}</span>건 기준
          </span>
          {session.kind === "admin" ? (
            <label className="flex items-center gap-2">
              <span className="text-[10px] uppercase tracking-wider">테넌트</span>
              <select
                className="rounded-lg border border-line bg-panel-2 px-2 py-1 text-[11px] text-ink outline-none focus:border-accent"
                onChange={(event) => setAuditOwner(event.target.value)}
                value={auditOwner}
              >
                <option value="all">전체</option>
                <option value="me">내 테넌트</option>
                {(audit?.tenants ?? [])
                  .filter((tenant) => tenant.actor !== audit?.selfActor)
                  .map((tenant) => (
                    <option key={tenant.actor} value={tenant.actor}>
                      {tenant.actor} · {tenant.count}건
                    </option>
                  ))}
              </select>
            </label>
          ) : (
            <span className="mono">내 테넌트 {audit?.selfActor ?? "—"}</span>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-xs">
            <thead className="bg-panel-2 text-[10px] uppercase tracking-wider text-muted">
              <tr>
                <th className="px-4 py-2.5 font-medium">#</th>
                <th className="px-4 py-2.5 font-medium">이벤트</th>
                <th className="px-4 py-2.5 font-medium">주체</th>
                <th className="px-4 py-2.5 font-medium">슬롯</th>
                <th className="px-4 py-2.5 font-medium">상태</th>
                <th className="px-4 py-2.5 font-medium">본문 해시</th>
                <th className="px-4 py-2.5 font-medium">체인 해시</th>
                <th className="px-4 py-2.5 font-medium">시각</th>
              </tr>
            </thead>
            <tbody>
              {(audit?.entries ?? []).map((entry) => (
                <tr className="border-t border-line/70" key={entry.seq}>
                  <td className="mono px-4 py-2.5 text-muted">{entry.seq}</td>
                  <td className="px-4 py-2.5 font-medium">{AUDIT_LABEL[entry.event] ?? entry.event}</td>
                  <td className="mono px-4 py-2.5 text-muted">
                    {entry.actor ?? "—"}
                    {entry.ownerActor && entry.ownerActor !== entry.actor ? (
                      <span className="ml-1 text-[10px] text-muted">→ {entry.ownerActor}</span>
                    ) : null}
                  </td>
                  <td className="px-4 py-2.5 text-muted">{entry.slotId ?? "—"}</td>
                  <td className="mono px-4 py-2.5">{entry.status ?? "—"}</td>
                  <td className="mono px-4 py-2.5 text-muted">{entry.bodyHash ?? "—"}</td>
                  <td className="mono px-4 py-2.5 text-muted">{entry.hash.slice(0, 10)}…</td>
                  <td className="mono px-4 py-2.5 text-muted">{entry.ts.slice(11, 19)}</td>
                </tr>
              ))}
              {audit && audit.entries.length === 0 ? (
                <tr>
                  <td className="px-4 py-8 text-center text-muted" colSpan={8}>
                    아직 기록이 없습니다. 시뮬레이터로 요청을 보내 보세요.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        {/* 영속 감사 기록 — 메모리 체인이 재시작으로 빗으면 여기서 본다. */}
        <div className="border-t border-line bg-panel px-6 py-4" data-testid="persisted-audit">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold">영속 감사 기록 (보안 이벤트)</h3>
              <p className="mt-0.5 text-[10px] leading-relaxed text-muted">
                슬롯 등록·킬/재개·삭제·쿨다운 해제·전체 로그아웃만 테넌트별 문서에 최근 40건 남깁니다. 인스턴스가
                바뀌거나 재시작해도 유지되며 uid·이메일·키는 저장하지 않습니다.
              </p>
            </div>
            {audit?.persistedAll || audit?.persisted ? (
              <span
                className={`mono inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] uppercase tracking-wider ${
                  (audit.persistedAll
                    ? audit.persistedAll.available && audit.persistedAll.tenants.every((tenant) => tenant.selfValid)
                    : audit.persisted!.available && audit.persisted!.selfValid)
                    ? "border-accent/30 bg-accent-soft text-accent"
                    : "border-warn/30 bg-warn-soft text-warn"
                }`}
              >
                {audit.persistedAll
                  ? audit.persistedAll.available
                    ? `전 테넌트 ${audit.persistedAll.tenants.length}곳`
                    : "조회 실패"
                  : audit.persisted!.available
                    ? audit.persisted!.selfValid
                      ? "hash ok"
                      : "hash mismatch"
                    : "조회 실패"}{" "}
                {audit.persistedAll
                  ? `· 읽기 ${audit.persistedAll.scanned}건${audit.persistedAll.truncated ? "+ 더 있음" : ""}`
                  : `· ${audit.persisted!.kept}/${audit.persisted!.total}건`}
              </span>
            ) : null}
          </div>
          {audit?.persistedAll ? (
            audit.persistedAll.tenants.length === 0 ? (
              <p className="mt-2 text-[11px] text-muted">아직 저장된 보안 이벤트가 없습니다.</p>
            ) : (
              <>
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full min-w-[560px] text-left text-[11px]" data-testid="persisted-tenant-table">
                    <thead className="text-[10px] uppercase tracking-wider text-muted">
                      <tr>
                        <th className="py-1.5 pr-3 font-medium">테넌트</th>
                        <th className="py-1.5 pr-3 font-medium">최근 보안 이벤트</th>
                        <th className="py-1.5 pr-3 font-medium">보관/누적</th>
                        <th className="py-1.5 pr-3 font-medium">해시</th>
                        <th className="py-1.5 pr-3 font-medium">갱신</th>
                        <th className="py-1.5 font-medium">상세</th>
                      </tr>
                    </thead>
                    <tbody>
                      {audit.persistedAll.tenants.map((tenant) => (
                        <tr className="border-t border-line/70" key={tenant.tenant}>
                          <td className="mono py-1.5 pr-3">{tenant.tenant}</td>
                          <td className="py-1.5 pr-3">
                            {tenant.latest ? (
                              <>
                                {AUDIT_LABEL[tenant.latest.event] ?? tenant.latest.event}{" "}
                                <span className="mono text-muted">{tenant.latest.ts.slice(5, 16).replace("T", " ")}</span>
                              </>
                            ) : (
                              <span className="text-muted">—</span>
                            )}
                          </td>
                          <td className="mono py-1.5 pr-3">
                            {tenant.kept}/{tenant.total}
                          </td>
                          <td className="py-1.5 pr-3">
                            <span className={tenant.selfValid ? "text-accent" : "text-warn"}>
                              {tenant.selfValid ? "ok" : `mismatch ${tenant.invalidSeq.slice(0, 3).join(",")}`}
                            </span>
                          </td>
                          <td className="mono py-1.5 pr-3 text-muted">
                            {tenant.updatedAt > 0
                              ? new Date(tenant.updatedAt).toISOString().slice(5, 16).replace("T", " ")
                              : "—"}
                          </td>
                          <td className="py-1.5">
                            <button
                              className="rounded-lg border border-line px-2 py-0.5 text-[10px] hover:border-accent/50"
                              onClick={() => setAuditOwner(tenant.tenant)}
                              type="button"
                            >
                              보기
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mt-2 text-[10px] leading-relaxed text-muted">
                  {audit.persistedAllNote ??
                    `문서 읽기는 최대 ${audit.persistedAll.readCap}건으로 제한합니다.`}{" "}
                  {audit.persistedAll.cached ? `· ${Math.round(audit.persistedAll.ageMs / 1000)}초 전 결과` : "· 방금 읽음"}
                </p>
              </>
            )
          ) : audit?.persisted == null ? (
            <p className="mt-2 text-[11px] text-muted">
              {audit?.persistedHow ?? "영속 기록을 불러오는 중입니다."}
            </p>
          ) : audit.persisted.entries.length === 0 ? (
            <p className="mt-2 text-[11px] text-muted">아직 저장된 보안 이벤트가 없습니다.</p>
          ) : (
            <ul className="mt-2 space-y-1">
              {audit.persisted.entries.slice(0, 8).map((entry) => (
                <li className="flex flex-wrap items-center gap-2 text-[11px]" key={`${entry.seq}_${entry.hash.slice(0, 8)}`}>
                  <span className="mono text-muted">{entry.ts.slice(5, 16).replace("T", " ")}</span>
                  <span className="font-medium">{AUDIT_LABEL[entry.event] ?? entry.event}</span>
                  <span className="mono text-muted">{entry.slotId ?? entry.actor ?? "—"}</span>
                  {entry.note ? <span className="truncate text-muted">{entry.note}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* 프록시 호출 요약 — 인스턴스·재시작과 무관하게 남는 일별 카운터 */}
      <ProxyStatsPanel />
    </div>
  );
}

function Kpi({
  icon,
  label,
  value,
  hint,
  tone = "default",
}: {
  icon: ReactNode;
  label: string;
  value: string;
  hint: string;
  tone?: "default" | "ok" | "warn" | "bad";
}) {
  const toneClass =
    tone === "ok"
      ? "text-accent"
      : tone === "warn"
        ? "text-warn"
        : tone === "bad"
          ? "text-bad"
          : "text-ink";
  return (
    <div className="rounded-2xl border border-line bg-panel p-4">
      <div className="flex items-center justify-between text-muted">
        <span className="text-[11px] font-medium uppercase tracking-wider">{label}</span>
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-panel-2">{icon}</span>
      </div>
      <p className={`mt-2 text-2xl font-semibold tracking-tight ${toneClass}`}>{value}</p>
      <p className="mt-0.5 text-[11px] text-muted">{hint}</p>
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className={`text-right ${mono ? "mono text-[11px]" : ""}`}>{value}</dd>
    </div>
  );
}
