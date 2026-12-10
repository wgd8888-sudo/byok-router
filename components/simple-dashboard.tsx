"use client";

import {
  ArrowRight,
  BarChart3,
  CircleAlert,
  CircleCheck,
  Copy,
  KeyRound,
  LoaderCircle,
  LogOut,
  MonitorX,
  Plus,
  RefreshCw,
  Share2,
  Trash2,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { firebaseSignOutClient } from "@/src/lib/firebase-client";
import { lastLogoutStatusText, type LastLogoutAllLike } from "@/src/lib/last-logout";
import { logoutAllMessage, type LogoutAllResultLike } from "@/src/lib/logout-all-message";
import { CATEGORY_META, CATEGORY_ORDER, PROVIDER_LIST, getProvider } from "@/src/lib/providers";
import { resolveShareSlotIds, summarizeShareScope, toggleSelected, type ShareScopeMode } from "@/src/lib/share-scope";
import type { ApiCategory, AuthMode, PublicSlot } from "@/src/lib/types";

interface SessionPayload {
  kind: "admin" | "user" | null;
  authenticated: boolean;
  revoked?: boolean;
  revocable?: boolean;
  /** 최근 전체 로그아웃(회원만). 폐기 기록이 없으면 null. */
  lastLogoutAll?: LastLogoutAllLike | null;
  principal: { kind: string; ownerId: string; uid: string | null; email: string | null } | null;
  locked: boolean;
  demoMode: boolean;
  adminLoginAvailable: boolean;
}

interface InviteRow {
  id: string;
  label: string;
  slotIds: number | "all";
  categories: ApiCategory[];
  perDayCalls: number;
  expiresAt: string;
  active: boolean;
  todayUsage?: { used: number; limit: number; remaining: number; callers: number; dayKey: string };
}

const HEALTH_LABEL: Record<string, string> = {
  healthy: "정상",
  cooldown: "쿨다운",
  paused: "정지",
  exhausted: "한도 소진",
  capped: "상한 도달",
};

const HEALTH_TONE: Record<string, string> = {
  healthy: "border-accent/30 bg-accent-soft text-accent",
  cooldown: "border-warn/30 bg-warn-soft text-warn",
  paused: "border-line bg-panel-2 text-muted",
  exhausted: "border-bad/30 bg-bad-soft text-bad",
  capped: "border-warn/30 bg-warn-soft text-warn",
};

const inputClass =
  "w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm outline-none transition focus:border-accent/60 focus:ring-2 focus:ring-accent/20";

export function SimpleDashboard() {
  const [session, setSession] = useState<SessionPayload | null>(null);
  const [slots, setSlots] = useState<PublicSlot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [category, setCategory] = useState<ApiCategory>("ai");
  const [providerId, setProviderId] = useState("openai");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [authMode, setAuthMode] = useState<AuthMode>("bearer");
  const [headerName, setHeaderName] = useState("");
  const [queryParam, setQueryParam] = useState("");
  const [adding, setAdding] = useState(false);
  const [formMessage, setFormMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [inviteLabel, setInviteLabel] = useState("팀 공유");
  const [inviteCalls, setInviteCalls] = useState("50");
  const [inviteDays, setInviteDays] = useState("7");
  const [shareScope, setShareScope] = useState<ShareScopeMode>("all");
  const [selectedSlotIds, setSelectedSlotIds] = useState<string[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [createdCode, setCreatedCode] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);

  const [confirmAllDevices, setConfirmAllDevices] = useState(false);
  const [allDevicesBusy, setAllDevicesBusy] = useState(false);
  const [allDevicesNotice, setAllDevicesNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const providersForCategory = useMemo(
    () => PROVIDER_LIST.filter((provider) => provider.category === category),
    [category],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sessionResponse, slotsResponse, invitesResponse] = await Promise.all([
        fetch("/api/auth/session", { cache: "no-store" }),
        fetch("/api/slots", { cache: "no-store" }),
        fetch("/api/share/invites", { cache: "no-store" }),
      ]);
      const sessionData = (await sessionResponse.json()) as SessionPayload;
      setSession(sessionData);
      if (sessionData.authenticated && slotsResponse.ok) {
        const data = (await slotsResponse.json()) as { slots: PublicSlot[] };
        setSlots(data.slots);
      }
      if (invitesResponse.ok) {
        const data = (await invitesResponse.json()) as { invites: InviteRow[] };
        setInvites(data.invites);
      }
      setError(null);
    } catch {
      setError("상태를 불러오지 못했습니다. 새로고침해 주세요.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (providersForCategory.length > 0 && !providersForCategory.some((p) => p.id === providerId)) {
      setProviderId(providersForCategory[0].id);
    }
  }, [providersForCategory, providerId]);

  const stats = useMemo(() => {
    const healthy = slots.filter((slot) => slot.health === "healthy").length;
    const calls = slots.reduce((sum, slot) => sum + slot.usage.dayCalls, 0);
    return { total: slots.length, healthy, calls };
  }, [slots]);

  async function addKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAdding(true);
    setFormMessage(null);
    try {
      const provider = getProvider(providerId);
      const body: Record<string, unknown> = {
        providerId,
        label: label.trim() || provider?.name || "내 키",
        apiKey: apiKey.trim(),
        category,
        monthlyQuota: 2000,
        caps: { perMinute: 30, perDay: 1000 },
      };
      if (providerId === "custom") {
        body.target = {
          baseUrl: baseUrl.trim(),
          authMode,
          headerName: headerName.trim() || undefined,
          queryParam: queryParam.trim() || undefined,
        };
      }
      const response = await fetch("/api/slots", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json().catch(() => null)) as { error?: { message?: string }; slot?: PublicSlot } | null;
      if (!response.ok) {
        setFormMessage({ kind: "error", text: data?.error?.message ?? "등록하지 못했습니다." });
        return;
      }
      setFormMessage({ kind: "ok", text: "키를 등록했습니다. 이제 라우터가 자동으로 고릅니다." });
      setApiKey("");
      setLabel("");
      setBaseUrl("");
      await load();
    } catch {
      setFormMessage({ kind: "error", text: "네트워크 오류로 등록하지 못했습니다." });
    } finally {
      setAdding(false);
    }
  }

  async function toggleSlot(slot: PublicSlot) {
    setBusyId(slot.id);
    try {
      await fetch(`/api/slots/${slot.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !slot.enabled }),
      });
      await load();
    } finally {
      setBusyId(null);
    }
  }

  async function removeSlot(slot: PublicSlot) {
    if (!window.confirm(`'${slot.label}' 키를 삭제할까요? 저장된 암호문도 함께 폐기됩니다.`)) return;
    setBusyId(slot.id);
    try {
      await fetch(`/api/slots/${slot.id}`, { method: "DELETE" });
      await load();
    } finally {
      setBusyId(null);
    }
  }

  async function createInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setShareBusy(true);
    setCreatedCode(null);
    try {
      const slotIds = resolveShareSlotIds(
        shareScope,
        selectedSlotIds,
        slots.map((slot) => slot.id),
      );
      if (!slotIds) {
        setError("공유할 키를 하나 이상 고르세요.");
        return;
      }
      const response = await fetch("/api/share/invites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label: inviteLabel,
          slotIds,
          categories: [],
          perDayCalls: Number(inviteCalls),
          ttlDays: Number(inviteDays),
        }),
      });
      const data = (await response.json().catch(() => null)) as { code?: string; error?: { message?: string } } | null;
      if (!response.ok) {
        setError(data?.error?.message ?? "초대를 만들지 못했습니다.");
        return;
      }
      setCreatedCode(data?.code ?? null);
      await load();
    } finally {
      setShareBusy(false);
    }
  }

  async function revokeInvite(id: string) {
    if (!window.confirm("이 초대를 폐기할까요? 이미 등록한 팀원도 더 이상 호출할 수 없습니다.")) return;
    await fetch(`/api/share/invites/${id}`, { method: "DELETE" });
    await load();
  }

  async function signOut() {
    await firebaseSignOutClient().catch(() => null);
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => null);
    window.location.href = "/";
  }

  /**
   * 모든 기기 로그아웃 — 서버가 이 시각 이전에 발급된 세션을 모두 폐기한다.
   * 이 브라우저의 Firebase 로그인도 함께 정리하고 첫 화면으로 돌아간다.
   */
  async function logoutAllDevices() {
    setAllDevicesBusy(true);
    setAllDevicesNotice(null);
    try {
      const response = await fetch("/api/auth/logout-all", { method: "POST" });
      const data = (await response.json().catch(() => null)) as
        | (LogoutAllResultLike & { ok?: boolean; error?: { message?: string } })
        | null;
      if (!response.ok) {
        setAllDevicesNotice({
          kind: "error",
          text: data?.error?.message ?? "세션을 폐기하지 못했습니다. 잠시 후 다시 시도해 주세요.",
        });
        return;
      }
      await firebaseSignOutClient().catch(() => null);
      setAllDevicesNotice({ kind: "ok", text: logoutAllMessage(data) });
      window.setTimeout(() => {
        window.location.href = "/";
      }, 1400);
    } catch {
      setAllDevicesNotice({ kind: "error", text: "네트워크 오류로 세션을 폐기하지 못했습니다." });
    } finally {
      setAllDevicesBusy(false);
    }
  }

  if (loading && !session) {
    return (
      <div className="mx-auto flex max-w-5xl items-center justify-center gap-2 px-5 py-24 text-sm text-muted">
        <LoaderCircle className="h-4 w-4 animate-spin" /> 불러오는 중…
      </div>
    );
  }

  if (!session?.authenticated) {
    // 서명이 유효한 폐기 쿠키로 들어온 경우 서버가 그 계정의 최근 전체 로그아웃 요약을 준다(v0.2.10).
    const revokedLogoutText = lastLogoutStatusText(session?.lastLogoutAll);
    return (
      <div className="mx-auto max-w-md px-5 py-20 text-center">
        <div className="rounded-3xl border border-line bg-panel p-8">
          <span className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-accent-soft text-accent">
            <KeyRound className="h-6 w-6" />
          </span>
          <h1 className="mt-4 text-lg font-bold">
            {session?.revoked ? "세션이 종료되었습니다" : "로그인이 필요합니다"}
          </h1>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {session?.revoked
              ? "모든 기기에서 로그아웃되어 이 기기의 세션이 서버에서 폐기되었습니다. 계속하려면 다시 로그인하세요. 키와 한도는 그대로입니다."
              : "내 키와 한도는 계정별로 따로 보관됩니다. 이메일·Google 중 편한 방법으로 시작하세요."}
          </p>
          {session?.revoked && revokedLogoutText ? (
            <p
              className="mt-3 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-xl border border-line bg-panel-2/60 px-3 py-2 text-[11px] text-muted"
              data-testid="revoked-last-logout"
            >
              <MonitorX className="h-3.5 w-3.5 shrink-0" />
              <span>{revokedLogoutText}</span>
            </p>
          ) : null}
          <Link
            className="mt-5 inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white"
            href="/login"
          >
            로그인 / 회원가입 <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </div>
    );
  }

  const displayName =
    session.principal?.kind === "user" ? session.principal.email ?? "내 계정" : "관리자 콘솔";
  const lastLogoutText = lastLogoutStatusText(session.lastLogoutAll);

  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 pt-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">내 보관함</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">{displayName}</h1>
          <p className="mt-1 text-xs text-muted">
            {session.principal?.kind === "user"
              ? "내가 등록한 키만 보이고, 호출 한도는 이 계정 안에서만 셉니다."
              : "관리자 세션입니다. 전체 슬롯·감사 로그는 고급 콘솔에서 볼 수 있습니다. 회원 계정으로 로그인하면 '모든 기기에서 로그아웃'을 쓸 수 있습니다."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {session.revocable ? (
            <button
              className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-panel px-3 py-2 text-xs text-muted hover:border-bad/40 hover:text-bad disabled:opacity-50"
              disabled={allDevicesBusy}
              onClick={() => {
                setAllDevicesNotice(null);
                setConfirmAllDevices(true);
              }}
              title="다른 기기의 라우터 세션과 Firebase 로그인까지 한 번에 끊습니다"
              type="button"
            >
              <MonitorX className="h-3.5 w-3.5" /> 모든 기기에서 로그아웃
            </button>
          ) : null}
          <button
            className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-panel px-3 py-2 text-xs text-muted hover:text-ink"
            onClick={() => void load()}
            type="button"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 새로고침
          </button>
          <button
            className="inline-flex items-center gap-1.5 rounded-xl border border-line bg-panel px-3 py-2 text-xs text-muted hover:text-ink"
            onClick={() => void signOut()}
            type="button"
          >
            <LogOut className="h-3.5 w-3.5" /> 로그아웃
          </button>
        </div>
      </div>

      {/* 최근 전체 로그아웃 기록 — 서버에 실제로 남은 결과만 보여 준다. */}
      {session.principal?.kind === "user" && lastLogoutText ? (
        <p className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-line bg-panel-2/60 px-3 py-2 text-[11px] text-muted">
          <MonitorX className="h-3.5 w-3.5 shrink-0" />
          <span>{lastLogoutText}</span>
        </p>
      ) : null}

      {confirmAllDevices && session.revocable ? (
        <section className="mb-5 rounded-2xl border border-warn/40 bg-warn-soft px-4 py-3">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <MonitorX className="h-4 w-4 text-warn" /> 지금 로그인된 모든 기기에서 로그아웃할까요?
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted">
            이 시각 이전에 발급된 세션이 서버에서 폐기되고, Firebase 로그인 세션도 함께 끊습니다(관리 자격증명이
            설정된 경우). 이 브라우저도 로그아웃되고, 다른 기기에서는 다시 로그인해야 합니다. 키와 한도는 그대로
            남습니다.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              className="inline-flex items-center gap-1.5 rounded-xl border border-bad/40 bg-bad-soft px-3 py-2 text-xs font-semibold text-bad disabled:opacity-60"
              disabled={allDevicesBusy}
              onClick={() => void logoutAllDevices()}
              type="button"
            >
              {allDevicesBusy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <MonitorX className="h-3.5 w-3.5" />}
              {allDevicesBusy ? "폐기하는 중…" : "모든 기기 로그아웃"}
            </button>
            <button
              className="rounded-xl border border-line bg-panel px-3 py-2 text-xs text-muted hover:text-ink disabled:opacity-50"
              disabled={allDevicesBusy}
              onClick={() => setConfirmAllDevices(false)}
              type="button"
            >
              취소
            </button>
          </div>
          {allDevicesNotice ? (
            <p
              className={`mt-2 rounded-lg border px-3 py-2 text-[11px] ${
                allDevicesNotice.kind === "ok"
                  ? "border-accent/30 bg-accent-soft text-accent"
                  : "border-bad/30 bg-bad-soft text-bad"
              }`}
            >
              {allDevicesNotice.text}
            </p>
          ) : null}
        </section>
      ) : null}

      {error ? (
        <p className="mb-4 flex items-center gap-2 rounded-xl border border-bad/30 bg-bad-soft px-4 py-2.5 text-xs text-bad">
          <CircleAlert className="h-4 w-4" /> {error}
        </p>
      ) : null}

      <section className="grid gap-3 sm:grid-cols-3">
        <Kpi label="등록한 키" value={`${stats.total}개`} hint={`정상 ${stats.healthy}개`} />
        <Kpi label="오늘 호출" value={`${stats.calls}회`} hint="키별 일일 카운터 합계" />
        <Kpi label="이번 달 남은 한도" value={`${Math.round(slots.reduce((s, x) => s + x.remainingRatio, 0) / Math.max(1, slots.length) * 100)}%`} hint="월 한도 대비 평균" />
      </section>

      <section className="mt-6 grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* 내 키 */}
        <div className="space-y-3">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <KeyRound className="h-4 w-4 text-accent" /> 내 키 {slots.length > 0 ? `(${slots.length})` : ""}
          </h2>
          {slots.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-panel px-6 py-12 text-center">
              <p className="text-sm font-medium">아직 등록한 키가 없습니다.</p>
              <p className="mt-1 text-xs text-muted">오른쪽에서 첫 키를 붙여넣으면 바로 사용할 수 있습니다.</p>
            </div>
          ) : (
            slots.map((slot) => (
              <div className="rounded-2xl border border-line bg-panel p-4" key={slot.id}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-semibold">{slot.label}</p>
                      <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${HEALTH_TONE[slot.health] ?? HEALTH_TONE.paused}`}>
                        {HEALTH_LABEL[slot.health] ?? slot.health}
                      </span>
                      <span className="rounded-md border border-line bg-panel-2 px-1.5 py-0.5 text-[10px] text-muted">
                        {CATEGORY_META[slot.category]?.label ?? slot.category}
                      </span>
                    </div>
                    <p className="mono mt-1 text-[11px] text-muted">
                      {getProvider(slot.providerId)?.name ?? slot.providerId} · {slot.maskedKey}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      className="rounded-lg border border-line px-2 py-1 text-[11px] text-muted hover:text-ink disabled:opacity-50"
                      disabled={busyId === slot.id}
                      onClick={() => void toggleSlot(slot)}
                      type="button"
                    >
                      {slot.enabled ? "일시정지" : "다시 켜기"}
                    </button>
                    <button
                      className="rounded-lg border border-line p-1.5 text-muted hover:text-bad disabled:opacity-50"
                      disabled={busyId === slot.id}
                      onClick={() => void removeSlot(slot)}
                      type="button"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="mt-3 flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-panel-2 ring-1 ring-inset ring-line">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-500"
                      style={{ width: `${Math.round(slot.remainingRatio * 100)}%` }}
                    />
                  </div>
                  <span className="mono text-[10px] text-muted">
                    잔여 {Math.round(slot.remainingRatio * 100)}% · 오늘 {slot.usage.dayCalls}회
                  </span>
                </div>
              </div>
            ))
          )}

          {slots.length > 0 ? (
            <div className="rounded-2xl border border-line bg-panel-2/60 p-4 text-[11px] leading-relaxed text-muted">
              <p className="mb-1 font-semibold text-ink">호출 예시</p>
              <pre className="mono overflow-x-auto rounded-lg bg-canvas p-3 text-[10px] leading-relaxed">
{`curl -X POST https://byok-router.vercel.app/api/v1/proxy \\
  -H 'content-type: application/json' \\
  -b cookies.txt \\
  -d '{"providerId":"openai","prompt":"안녕"}'`}
              </pre>
            </div>
          ) : null}
        </div>

        {/* 키 추가 */}
        <div className="space-y-4">
          <form className="rounded-3xl border border-line bg-panel p-5" onSubmit={addKey}>
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Plus className="h-4 w-4 text-accent" /> 키 추가
            </h2>
            <p className="mt-1 text-[11px] text-muted">범주를 고르고 키를 붙여넣으면 끝입니다.</p>

            <div className="mt-3 grid grid-cols-2 gap-1.5">
              {CATEGORY_ORDER.map((key) => (
                <button
                  className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                    category === key
                      ? "border-accent/40 bg-accent-soft text-accent"
                      : "border-line bg-panel-2 text-muted hover:text-ink"
                  }`}
                  key={key}
                  onClick={() => setCategory(key)}
                  type="button"
                >
                  {CATEGORY_META[key].label}
                </button>
              ))}
            </div>

            <label className="mt-3 block text-[11px] font-medium text-muted">제공자</label>
            <select className={`${inputClass} mt-1`} onChange={(event) => setProviderId(event.target.value)} value={providerId}>
              {providersForCategory.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>

            {providerId === "custom" ? (
              <div className="mt-3 space-y-2">
                <label className="block text-[11px] font-medium text-muted">기본 주소 (https)</label>
                <input
                  className={inputClass}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder="https://api.myserver.com/v1"
                  required
                  value={baseUrl}
                />
                <label className="block text-[11px] font-medium text-muted">인증 방식</label>
                <select className={inputClass} onChange={(event) => setAuthMode(event.target.value as AuthMode)} value={authMode}>
                  <option value="bearer">Authorization: Bearer</option>
                  <option value="x-api-key">x-api-key 헤더</option>
                  <option value="query">쿼리 파라미터</option>
                  <option value="header-pair">헤더 두 개 (키:시크릿)</option>
                  <option value="none">없음</option>
                </select>
                {authMode === "x-api-key" || authMode === "header-pair" ? (
                  <input
                    className={inputClass}
                    onChange={(event) => setHeaderName(event.target.value)}
                    placeholder="헤더 이름 (기본 x-api-key)"
                    value={headerName}
                  />
                ) : null}
                {authMode === "query" ? (
                  <input
                    className={inputClass}
                    onChange={(event) => setQueryParam(event.target.value)}
                    placeholder="쿼리 이름 (기본 key)"
                    value={queryParam}
                  />
                ) : null}
              </div>
            ) : null}

            <label className="mt-3 block text-[11px] font-medium text-muted">이름 (선택)</label>
            <input
              className={`${inputClass} mt-1`}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={getProvider(providerId)?.name ?? "내 키"}
              value={label}
            />

            <label className="mt-3 block text-[11px] font-medium text-muted">
              API 키 {getProvider(providerId)?.auth === "header-pair" ? "(ID:시크릿)" : ""}
            </label>
            <input
              autoComplete="off"
              className={`${inputClass} mt-1`}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="여기에만 붙여넣으세요"
              required={!(providerId === "custom" && authMode === "none")}
              type="password"
              value={apiKey}
            />

            <button
              className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
              disabled={adding}
              type="submit"
            >
              {adding ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {adding ? "등록 중…" : "키 등록"}
            </button>
            {formMessage ? (
              <p
                className={`mt-3 rounded-lg border px-3 py-2 text-[11px] ${
                  formMessage.kind === "ok" ? "border-accent/30 bg-accent-soft text-accent" : "border-bad/30 bg-bad-soft text-bad"
                }`}
              >
                {formMessage.text}
              </p>
            ) : null}
            <p className="mt-3 text-[10px] leading-relaxed text-muted">
              키는 서버에서 레코드별 열쇠로 암호화되고, 화면에는 끝 4자리만 남습니다.
            </p>
          </form>

          {/* 팀 공유 */}
          <div className="rounded-3xl border border-line bg-panel p-5" id="share">
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <Users className="h-4 w-4 text-accent" /> 팀에 안전하게 공유
            </h2>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              초대 코드에 일일 호출 수와 만료일을 묶습니다. 코드는 만들 때 한 번만 보입니다.
            </p>
            <form className="mt-3 space-y-2" onSubmit={createInvite}>
              <input className={inputClass} onChange={(event) => setInviteLabel(event.target.value)} value={inviteLabel} />

              <div className="rounded-xl border border-line bg-panel-2 p-2.5">
                <p className="text-[10px] font-semibold text-muted">공유할 키</p>
                <div className="mt-1.5 flex gap-1.5">
                  {([
                    { key: "all" as const, text: "모든 키" },
                    { key: "selected" as const, text: "키 선택" },
                  ]).map((option) => (
                    <button
                      className={`flex-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                        shareScope === option.key
                          ? "border-accent/40 bg-accent-soft text-accent"
                          : "border-line bg-panel text-muted hover:text-ink"
                      }`}
                      key={option.key}
                      onClick={() => {
                        setShareScope(option.key);
                        if (option.key === "selected" && selectedSlotIds.length === 0) {
                          setSelectedSlotIds(slots.map((slot) => slot.id));
                        }
                      }}
                      type="button"
                    >
                      {option.text}
                    </button>
                  ))}
                </div>
                {shareScope === "selected" ? (
                  slots.length === 0 ? (
                    <p className="mt-2 text-[10px] text-muted">먼저 키를 등록하면 골라서 공유할 수 있습니다.</p>
                  ) : (
                    <ul className="mt-2 space-y-1">
                      {slots.map((slot) => (
                        <li key={slot.id}>
                          <label className="flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-[11px] hover:bg-panel">
                            <input
                              checked={selectedSlotIds.includes(slot.id)}
                              className="h-3.5 w-3.5 accent-emerald-500"
                              onChange={(event) =>
                                setSelectedSlotIds((current) => toggleSelected(current, slot.id, event.target.checked))
                              }
                              type="checkbox"
                            />
                            <span className="truncate">{slot.label}</span>
                            <span className="mono ml-auto shrink-0 text-[10px] text-muted">{slot.maskedKey}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )
                ) : (
                  <p className="mt-2 text-[10px] text-muted">새로 추가하는 키까지 포함해 내 키 전부를 엽니다.</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="text-[10px] text-muted">
                  일일 호출
                  <input className={`${inputClass} mt-1`} onChange={(event) => setInviteCalls(event.target.value)} type="number" value={inviteCalls} />
                </label>
                <label className="text-[10px] text-muted">
                  유효 기간(일)
                  <input className={`${inputClass} mt-1`} onChange={(event) => setInviteDays(event.target.value)} type="number" value={inviteDays} />
                </label>
              </div>
              <button
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-panel-2 px-3 py-2 text-xs font-semibold text-ink disabled:opacity-60"
                disabled={shareBusy || (shareScope === "selected" && selectedSlotIds.length === 0)}
                type="submit"
              >
                {shareBusy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Share2 className="h-3.5 w-3.5" />}
                초대 코드 만들기
              </button>
            </form>

            {createdCode ? (
              <div className="mt-3 rounded-xl border border-accent/30 bg-accent-soft p-3">
                <p className="text-[10px] font-semibold text-accent">초대 코드(지금만 표시)</p>
                <div className="mt-1 flex items-center gap-2">
                  <code className="mono flex-1 truncate rounded-md bg-panel px-2 py-1 text-[11px]">{createdCode}</code>
                  <button
                    className="rounded-md border border-accent/30 px-2 py-1 text-[10px] font-semibold text-accent"
                    onClick={() => void navigator.clipboard?.writeText(`${window.location.origin}/join/${createdCode}`)}
                    type="button"
                  >
                    <Copy className="mr-1 inline h-3 w-3" />
                    링크 복사
                  </button>
                </div>
              </div>
            ) : null}

            {invites.length > 0 ? (
              <ul className="mt-3 space-y-1.5">
                {invites.map((invite) => {
                  const usage = invite.todayUsage;
                  const limit = usage?.limit ?? invite.perDayCalls;
                  const used = usage?.used ?? 0;
                  const ratio = limit > 0 ? Math.min(1, used / limit) : 0;
                  return (
                  <li className="rounded-lg border border-line bg-panel-2 px-3 py-2" key={invite.id}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[11px] font-medium">{invite.label}</p>
                        <p className="mono text-[10px] text-muted">
                          하루 {invite.perDayCalls}회 · {summarizeShareScope(invite.slotIds)} · ~{invite.expiresAt.slice(0, 10)}
                        </p>
                      </div>
                      {invite.active ? (
                        <button className="shrink-0 text-[10px] text-bad hover:underline" onClick={() => void revokeInvite(invite.id)} type="button">
                          폐기
                        </button>
                      ) : (
                        <span className="shrink-0 text-[10px] text-muted">종료</span>
                      )}
                    </div>
                    <div className="mt-1.5 flex items-center gap-2">
                      <div className="h-1 w-16 overflow-hidden rounded-full bg-panel ring-1 ring-inset ring-line">
                        <div
                          className={`h-full rounded-full ${used >= limit && limit > 0 ? "bg-bad" : "bg-gradient-to-r from-emerald-400 to-cyan-500"}`}
                          style={{ width: `${Math.round(ratio * 100)}%` }}
                        />
                      </div>
                      <p className="mono text-[10px] text-muted">
                        오늘 {used} / {limit}회
                        {usage && usage.callers > 0 ? ` · ${usage.callers}명` : ""}
                      </p>
                    </div>
                  </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        </div>
      </section>

      <section className="mt-6 grid gap-3 sm:grid-cols-3">
        <Link className="rounded-2xl border border-line bg-panel p-4 transition hover:border-accent/40" href="/console">
          <p className="flex items-center gap-1.5 text-sm font-semibold">
            <BarChart3 className="h-4 w-4 text-accent" /> 고급 콘솔
          </p>
          <p className="mt-1 text-[11px] text-muted">슬롯·감사 로그·시뮬레이터까지</p>
        </Link>
        <Link className="rounded-2xl border border-line bg-panel p-4 transition hover:border-accent/40" href="/market">
          <p className="flex items-center gap-1.5 text-sm font-semibold">
            <Share2 className="h-4 w-4 text-accent" /> API 마켓
          </p>
          <p className="mt-1 text-[11px] text-muted">내 API 를 공개하고 사용량 보기</p>
        </Link>
        <Link className="rounded-2xl border border-line bg-panel p-4 transition hover:border-accent/40" href="/architecture">
          <p className="flex items-center gap-1.5 text-sm font-semibold">
            <CircleCheck className="h-4 w-4 text-accent" /> 동작 원리
          </p>
          <p className="mt-1 text-[11px] text-muted">암호화·라우팅·SSRF 가드</p>
        </Link>
      </section>
    </div>
  );
}

function Kpi({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-2xl border border-line bg-panel p-4">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight">{value}</p>
      <p className="mt-0.5 text-[11px] text-muted">{hint}</p>
    </div>
  );
}
