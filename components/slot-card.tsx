"use client";

import { Clock, Gauge, Power, RotateCcw, Trash2, Zap } from "lucide-react";
import {
  HEALTH_META,
  formatDuration,
  formatNumber,
  formatPercent,
  providerMark,
  providerName,
  providerTone,
} from "@/components/provider-ui";
import { describeLimits } from "@/src/lib/rate-limits";
import type { PublicSlot } from "@/src/lib/types";

interface SlotCardProps {
  slot: PublicSlot;
  now: number;
  busy: boolean;
  onToggle: (slot: PublicSlot) => void;
  onResetCooldown: (slot: PublicSlot) => void;
  onDelete: (slot: PublicSlot) => void;
}

export function SlotCard({ slot, now, busy, onToggle, onResetCooldown, onDelete }: SlotCardProps) {
  const health = HEALTH_META[slot.health] ?? HEALTH_META.healthy;
  const remaining = Math.max(0, slot.monthlyQuota - slot.usedQuota);
  const percent = Math.max(0, Math.min(100, slot.remainingRatio * 100));
  const low = percent <= 20;
  const cooldownLeft = slot.cooldownUntil ? Math.max(0, slot.cooldownUntil - now) : 0;
  const limitSummary = describeLimits(slot.limits, now);

  return (
    <article
      className={`relative flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5 transition hover:border-accent/30 ${
        slot.enabled ? "" : "opacity-70"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <span
            className={`grid h-10 w-10 place-items-center rounded-xl bg-gradient-to-br text-[11px] font-bold tracking-wider shadow-sm ${providerTone(
              slot.providerId,
            )}`}
          >
            {providerMark(slot.providerId)}
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{slot.label}</p>
            <p className="text-[11px] text-muted">
              {providerName(slot.providerId)}
              <span className="mx-1.5 text-line">·</span>
              {slot.tier === "personal" ? "개인 슬롯" : `공유 풀 · 가중치 ${slot.weight}`}
            </p>
          </div>
        </div>
        <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${health.chip}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${health.dot} ${slot.health === "healthy" ? "animate-pulse-dot" : ""}`} />
          {health.label}
        </span>
      </div>

      <div className="flex items-center justify-between rounded-lg border border-line bg-panel-2 px-3 py-2">
        <span className="mono text-xs text-muted">API KEY</span>
        <span className="mono text-xs font-medium tracking-tight">{slot.maskedKey}</span>
      </div>

      <div className="space-y-2">
        <div className="flex items-baseline justify-between">
          <span className="text-xs text-muted">잔여 한도</span>
          <span className={`mono text-xs font-semibold ${low ? "text-warn" : "text-ink"}`}>
            {formatPercent(slot.remainingRatio)}
          </span>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-panel-2 ring-1 ring-inset ring-line">
          <div
            className={`h-full rounded-full bg-gradient-to-r transition-all duration-500 ${
              low ? "from-amber-400 to-rose-500" : "from-emerald-400 to-cyan-500"
            }`}
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="flex items-center justify-between text-[11px] text-muted">
          <span className="mono">
            {formatNumber(remaining)} / {formatNumber(slot.monthlyQuota)} 남음
          </span>
          <span className="mono">
            분 {slot.caps.perMinute} · 일 {formatNumber(slot.caps.perDay)}
          </span>
        </div>
      </div>

      {limitSummary ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-panel-2/60 px-3 py-2 text-[10px] text-muted">
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <Gauge className="h-3 w-3" /> 업스트림 헤더
          </span>
          <span className="mono truncate text-right">{limitSummary}</span>
        </div>
      ) : null}

      {cooldownLeft > 0 ? (
        <div className="flex items-center justify-between rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-[11px] text-warn">
          <span className="inline-flex items-center gap-1.5">
            <Clock className="h-3.5 w-3.5" />
            쿨다운 {formatDuration(cooldownLeft)} 남음
          </span>
          <button
            className="inline-flex items-center gap-1 rounded-md border border-warn/40 px-2 py-1 font-medium transition hover:bg-warn/10 disabled:opacity-50"
            disabled={busy}
            onClick={() => onResetCooldown(slot)}
            type="button"
          >
            <RotateCcw className="h-3 w-3" /> 해제
          </button>
        </div>
      ) : null}

      <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3">
        <button
          aria-pressed={slot.enabled}
          className={`inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
            slot.enabled
              ? "text-accent hover:bg-accent-soft"
              : "text-bad hover:bg-bad-soft"
          }`}
          disabled={busy}
          onClick={() => onToggle(slot)}
          title={slot.enabled ? "킬 스위치로 이 슬롯을 즉시 차단" : "슬롯 다시 켜기"}
          type="button"
        >
          <Power className="h-3.5 w-3.5" />
          {slot.enabled ? "킬 스위치" : "다시 켜기"}
        </button>

        <div className="flex items-center gap-3 text-[11px] text-muted">
          {slot.lastStatus ? (
            <span className="mono inline-flex items-center gap-1">
              <Zap className="h-3 w-3" />
              {slot.lastStatus}
            </span>
          ) : null}
          <button
            aria-label={`${slot.label} 삭제`}
            className="rounded-md p-1.5 transition hover:bg-bad-soft hover:text-bad disabled:opacity-50"
            disabled={busy}
            onClick={() => onDelete(slot)}
            type="button"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </article>
  );
}
