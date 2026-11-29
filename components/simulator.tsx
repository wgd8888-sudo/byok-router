"use client";

import { ArrowRight, CircleAlert, CircleCheck, Play, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import {
  providerMark,
  providerName,
  providerTone,
} from "@/components/provider-ui";
import type { ProxyResult, PublicSlot, SimulatedFailure } from "@/src/lib/types";

type Injection = "none" | "429" | "500" | "401" | "429+500";

const INJECTIONS: Array<{ value: Injection; label: string; failures: SimulatedFailure[] }> = [
  { value: "none", label: "장애 없음", failures: [] },
  { value: "429", label: "429 첫 시도", failures: [429] },
  { value: "500", label: "500 첫 시도", failures: [500] },
  { value: "401", label: "401 키 오류", failures: [401] },
  { value: "429+500", label: "429 → 500", failures: [429, 500] },
];

interface SimulatorProps {
  slots: PublicSlot[];
  demo: boolean;
  onFinished: () => void;
}

export function Simulator({ slots, demo, onFinished }: SimulatorProps) {
  const providers = useMemo<string[]>(() => {
    const ids = [...new Set(slots.map((slot) => slot.providerId))];
    return ids.length > 0 ? ids : ["openai"];
  }, [slots]);
  const [providerId, setProviderId] = useState<string>(providers[0]);
  const [prompt, setPrompt] = useState("BYOK 라우터 연결 테스트");
  const [injection, setInjection] = useState<Injection>("none");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ProxyResult | null>(null);
  const [httpStatus, setHttpStatus] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeProvider = providers.includes(providerId) ? providerId : providers[0];

  const candidates = useMemo(
    () =>
      slots
        .filter((slot) => slot.providerId === activeProvider)
        .slice()
        .sort((a, b) => {
          if (a.tier !== b.tier) return a.tier === "personal" ? -1 : 1;
          return b.remainingRatio - a.remainingRatio;
        }),
    [slots, activeProvider],
  );

  async function run() {
    setRunning(true);
    setError(null);
    setResult(null);
    setHttpStatus(null);
    const failures = INJECTIONS.find((item) => item.value === injection)?.failures ?? [];

    try {
      const response = await fetch("/api/v1/proxy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerId: activeProvider,
          prompt,
          simulate: failures.length > 0 ? { failures } : undefined,
        }),
      });
      const data = (await response.json()) as ProxyResult | { error?: { message?: string } };
      setHttpStatus(response.status);
      if ("trace" in data) {
        setResult(data);
      } else {
        setError(data.error?.message ?? "요청이 거부되었습니다.");
      }
    } catch {
      setError("네트워크 오류로 요청을 보내지 못했습니다.");
    } finally {
      setRunning(false);
      onFinished();
    }
  }

  return (
    <section className="overflow-hidden rounded-3xl border border-line bg-panel" id="simulator">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-panel-2/60 px-6 py-4">
        <div className="flex items-center gap-3">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-ink/5 text-ink dark:bg-white/5">
            <Terminal className="h-4 w-4" />
          </span>
          <div>
            <h2 className="text-sm font-semibold">라우팅 시뮬레이터</h2>
            <p className="text-[11px] text-muted">
              장애를 주입하면 쿨다운 전환과 다음 슬롯 폴백을 그대로 재현합니다.
            </p>
          </div>
        </div>
        <span className="mono rounded-full border border-line bg-panel px-2.5 py-1 text-[10px] uppercase tracking-wider text-muted">
          POST /api/v1/proxy
        </span>
      </div>

      <div className="grid gap-6 p-6 lg:grid-cols-2">
        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Provider</span>
            <select
              className="w-full rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-sm outline-none transition focus:border-accent/50"
              onChange={(event) => setProviderId(event.target.value)}
              value={activeProvider}
            >
              {providers.map((id) => (
                <option key={id} value={id}>
                  {providerName(id as PublicSlot["providerId"])}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Prompt</span>
            <textarea
              className="h-20 w-full resize-none rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-sm outline-none transition focus:border-accent/50"
              maxLength={8000}
              onChange={(event) => setPrompt(event.target.value)}
              value={prompt}
            />
          </label>

          <div className="space-y-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted">장애 주입</span>
            <div className="flex flex-wrap gap-1.5">
              {INJECTIONS.map((item) => (
                <button
                  className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                    injection === item.value
                      ? "border-accent/50 bg-accent-soft text-accent"
                      : "border-line bg-panel text-muted hover:text-ink"
                  }`}
                  key={item.value}
                  onClick={() => setInjection(item.value)}
                  type="button"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-line bg-panel-2 p-3">
            <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-muted">예상 후보 순서</p>
            {candidates.length === 0 ? (
              <p className="text-xs text-muted">이 provider 에 등록된 슬롯이 없습니다.</p>
            ) : (
              <ol className="space-y-1.5">
                {candidates.map((slot, index) => (
                  <li className="flex items-center gap-2 text-xs" key={slot.id}>
                    <span className="mono grid h-5 w-5 place-items-center rounded-md border border-line bg-panel text-[10px] text-muted">
                      {index + 1}
                    </span>
                    <span
                      className={`h-5 w-5 rounded-md bg-gradient-to-br text-center text-[9px] font-bold leading-5 ${providerTone(
                        slot.providerId,
                      )}`}
                    >
                      {providerMark(slot.providerId)}
                    </span>
                    <span className="truncate font-medium">{slot.label}</span>
                    <span className="mono ml-auto text-muted">{Math.round(slot.remainingRatio * 100)}%</span>
                    {slot.health !== "healthy" ? (
                      <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[10px] text-warn">
                        {slot.health === "cooldown" ? "쿨다운" : slot.health === "paused" ? "정지" : "제외"}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </div>

          <button
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-3 text-sm font-semibold text-white shadow-[0_14px_30px_-16px_rgba(5,150,105,0.9)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60"
            disabled={running || candidates.length === 0}
            onClick={run}
            type="button"
          >
            {running ? "라우팅 중…" : "요청 보내기"}
            {running ? null : <Play className="h-4 w-4" />}
          </button>
          {demo ? (
            <p className="text-center text-[11px] text-muted">
              데모 모드: 외부 API 대신 모의 업스트림으로 호출합니다(실제 과금 없음).
            </p>
          ) : null}
        </div>

        <div className="space-y-4">
          <div className="rounded-xl border border-line bg-panel-2 p-3">
            <div className="mb-2 flex items-center justify-between">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted">라우팅 트레이스</p>
              {httpStatus ? (
                <span
                  className={`mono rounded-md px-2 py-0.5 text-[10px] font-semibold ${
                    result?.ok ? "bg-accent-soft text-accent" : "bg-bad-soft text-bad"
                  }`}
                >
                  HTTP {httpStatus}
                </span>
              ) : null}
            </div>

            {error ? (
              <p className="flex items-start gap-2 text-xs text-bad">
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {error}
              </p>
            ) : null}

            {!result && !error ? (
              <p className="py-6 text-center text-xs text-muted">아직 호출 기록이 없습니다.</p>
            ) : null}

            {result ? (
              <ol className="space-y-2">
                {result.trace.map((step) => (
                  <li className="flex items-start gap-2.5" key={`${step.attempt}-${step.slotId}`}>
                    <span className="mono mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-md border border-line bg-panel text-[10px] text-muted">
                      {step.attempt}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-medium">{step.label}</span>
                        <span
                          className={`mono rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            step.status && step.status >= 200 && step.status < 300
                              ? "bg-accent-soft text-accent"
                              : "bg-bad-soft text-bad"
                          }`}
                        >
                          {step.status ?? "ERR"}
                        </span>
                        {step.tier === "pool" ? (
                          <span className="rounded bg-panel px-1 text-[10px] text-muted">pool</span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted">{step.note}</p>
                    </div>
                    {step.attempt < result.trace.length ? (
                      <ArrowRight className="mt-1 h-3 w-3 shrink-0 text-muted" />
                    ) : step.status && step.status < 300 ? (
                      <CircleCheck className="mt-1 h-3.5 w-3.5 shrink-0 text-accent" />
                    ) : (
                      <CircleAlert className="mt-1 h-3.5 w-3.5 shrink-0 text-bad" />
                    )}
                  </li>
                ))}
              </ol>
            ) : null}
          </div>

          <div className="rounded-xl border border-line bg-[#0a0f1c] p-3 dark:bg-[#04070e]">
            <p className="mono mb-2 text-[10px] uppercase tracking-wider text-slate-400">response</p>
            <pre className="mono max-h-56 overflow-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-emerald-300">
{result
  ? JSON.stringify(result.response ?? result.error, null, 2)
  : "// 요청을 보내면 여기에 업스트림 응답이 표시됩니다."}
            </pre>
          </div>

          <p className="text-[11px] text-muted">
            요청 본문은 저장하지 않고 해시만 감사 로그에 남깁니다. 응답·트레이스에는 키 원문이 포함되지 않습니다.
          </p>
        </div>
      </div>
    </section>
  );
}
