import { PROVIDER_LIST, getProvider } from "@/src/lib/providers";
import type { ProviderId } from "@/src/lib/types";

export const PROVIDER_OPTIONS = PROVIDER_LIST.map((provider) => ({
  id: provider.id,
  name: provider.name,
  mark: provider.mark,
  defaultModel: provider.defaultModel,
  auth: provider.auth,
  docsUrl: provider.docsUrl,
}));

const TONES: Record<string, string> = {
  openai: "from-emerald-500/90 to-teal-600 text-white",
  anthropic: "from-amber-500/90 to-orange-600 text-white",
  google: "from-sky-500/90 to-indigo-600 text-white",
  groq: "from-fuchsia-500/90 to-purple-600 text-white",
  openrouter: "from-slate-500/90 to-slate-700 text-white",
  kakao: "from-yellow-400/95 to-amber-500 text-slate-900",
};

export function providerName(id: ProviderId): string {
  return getProvider(id)?.name ?? id;
}

export function providerMark(id: ProviderId): string {
  return getProvider(id)?.mark ?? id.slice(0, 2).toUpperCase();
}

export function providerTone(id: ProviderId): string {
  return TONES[id] ?? "from-slate-500 to-slate-700 text-white";
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("ko-KR").format(value);
}

export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(ratio > 0.995 ? 0 : 1)}%`;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return `${seconds}초`;
  return `${minutes}분 ${String(seconds).padStart(2, "0")}초`;
}

export const HEALTH_META: Record<
  string,
  { label: string; dot: string; chip: string }
> = {
  healthy: { label: "정상", dot: "bg-accent", chip: "border-accent/30 bg-accent-soft text-accent" },
  cooldown: { label: "쿨다운", dot: "bg-warn", chip: "border-warn/30 bg-warn-soft text-warn" },
  paused: { label: "정지", dot: "bg-muted", chip: "border-line bg-panel-2 text-muted" },
  exhausted: { label: "한도 소진", dot: "bg-bad", chip: "border-bad/30 bg-bad-soft text-bad" },
  capped: { label: "상한 도달", dot: "bg-warn", chip: "border-warn/30 bg-warn-soft text-warn" },
};
