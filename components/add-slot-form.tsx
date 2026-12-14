"use client";

import { ChevronDown, KeyRound, Plus, ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { PROVIDER_OPTIONS } from "@/components/provider-ui";
import { describeFreeLimit, providerFreeLimitProfile } from "@/src/lib/provider-limits";

interface AddSlotFormProps {
  onCreated: () => void;
}

interface FormState {
  providerId: string;
  label: string;
  apiKey: string;
  monthlyQuota: string;
  tier: "personal" | "pool";
  weight: string;
  perMinute: string;
  perDay: string;
}

const INITIAL: FormState = {
  providerId: "openai",
  label: "",
  apiKey: "",
  monthlyQuota: "1000",
  tier: "personal",
  weight: "1",
  perMinute: "30",
  perDay: "1000",
};

export function AddSlotForm({ onCreated }: AddSlotFormProps) {
  const [form, setForm] = useState<FormState>(INITIAL);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [advanced, setAdvanced] = useState(false);

  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  const freeLimit = providerFreeLimitProfile(form.providerId);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch("/api/slots", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerId: form.providerId,
          label: form.label,
          apiKey: form.apiKey,
          monthlyQuota: Number(form.monthlyQuota),
          tier: form.tier,
          weight: Number(form.weight),
          caps: { perMinute: Number(form.perMinute), perDay: Number(form.perDay) },
        }),
      });
      const data = (await response.json()) as {
        slot?: { maskedKey: string; label: string };
        error?: { message?: string };
      };
      if (!response.ok) {
        setMessage({ kind: "error", text: data.error?.message ?? "등록에 실패했습니다." });
        return;
      }
      setMessage({
        kind: "ok",
        text: `${data.slot?.label ?? "슬롯"} 등록 완료 · ${data.slot?.maskedKey ?? "마스킹됨"}`,
      });
      setForm((current) => ({ ...INITIAL, providerId: current.providerId, tier: current.tier }));
      onCreated();
    } catch {
      setMessage({ kind: "error", text: "네트워크 오류로 등록하지 못했습니다." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-3xl border border-line bg-panel p-6" id="add-slot">
      <div className="mb-4 flex items-center gap-3">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-accent-soft text-accent">
          <Plus className="h-4 w-4" />
        </span>
        <div>
          <h2 className="text-sm font-semibold">슬롯 추가</h2>
          <p className="text-[11px] text-muted">키는 서버에서 봉투 암호화되어 저장됩니다.</p>
        </div>
      </div>

      <form className="space-y-3" onSubmit={submit}>
        <label className="block space-y-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted">Provider</span>
          <select
            className="w-full rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-sm outline-none focus:border-accent/50"
            onChange={(event) => update("providerId", event.target.value)}
            value={form.providerId}
          >
            {PROVIDER_OPTIONS.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
          {freeLimit ? (
            <span className="block text-[10px] leading-relaxed text-muted" data-testid="provider-free-limit">
              {freeLimit.effectiveFrom}부터 {describeFreeLimit(freeLimit)} ·{" "}
              <a
                className="underline decoration-dotted underline-offset-2"
                href={freeLimit.docsUrl}
                rel="noreferrer"
                target="_blank"
              >
                공식 한도
              </a>
              <br />
              {freeLimit.note}
            </span>
          ) : null}
        </label>

        <label className="block space-y-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted">라벨</span>
          <input
            className="w-full rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-sm outline-none focus:border-accent/50"
            maxLength={60}
            onChange={(event) => update("label", event.target.value)}
            placeholder="예: 내 OpenAI 메인"
            required
            value={form.label}
          />
        </label>

        <label className="block space-y-1.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-muted">API 키</span>
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <input
              autoComplete="off"
              className="mono w-full rounded-xl border border-line bg-panel-2 py-2.5 pl-9 pr-3 text-sm outline-none focus:border-accent/50"
              minLength={8}
              onChange={(event) => update("apiKey", event.target.value)}
              placeholder="sk-..."
              required
              spellCheck={false}
              type="password"
              value={form.apiKey}
            />
          </div>
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted">월 한도</span>
            <input
              className="mono w-full rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-sm outline-none focus:border-accent/50"
              min={1}
              onChange={(event) => update("monthlyQuota", event.target.value)}
              type="number"
              value={form.monthlyQuota}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted">티어</span>
            <select
              className="w-full rounded-xl border border-line bg-panel-2 px-3 py-2.5 text-sm outline-none focus:border-accent/50"
              onChange={(event) => update("tier", event.target.value as "personal" | "pool")}
              value={form.tier}
            >
              <option value="personal">개인 (1층)</option>
              <option value="pool">공유 풀 (2층)</option>
            </select>
          </label>
        </div>

        <button
          className="flex w-full items-center justify-between rounded-xl border border-line bg-panel-2 px-3 py-2 text-[11px] font-medium text-muted transition hover:text-ink"
          onClick={() => setAdvanced((value) => !value)}
          type="button"
        >
          고급 설정 (가중치·분당/일일 상한)
          <ChevronDown className={`h-3.5 w-3.5 transition ${advanced ? "rotate-180" : ""}`} />
        </button>

        {advanced ? (
          <div className="grid grid-cols-3 gap-3 rounded-xl border border-line bg-panel-2/60 p-3">
            <label className="block space-y-1.5">
              <span className="text-[10px] uppercase tracking-wider text-muted">가중치</span>
              <input
                className="mono w-full rounded-lg border border-line bg-panel px-2 py-1.5 text-xs outline-none focus:border-accent/50"
                max={10}
                min={1}
                onChange={(event) => update("weight", event.target.value)}
                type="number"
                value={form.weight}
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[10px] uppercase tracking-wider text-muted">분당</span>
              <input
                className="mono w-full rounded-lg border border-line bg-panel px-2 py-1.5 text-xs outline-none focus:border-accent/50"
                max={600}
                min={1}
                onChange={(event) => update("perMinute", event.target.value)}
                type="number"
                value={form.perMinute}
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[10px] uppercase tracking-wider text-muted">일일</span>
              <input
                className="mono w-full rounded-lg border border-line bg-panel px-2 py-1.5 text-xs outline-none focus:border-accent/50"
                max={1000000}
                min={1}
                onChange={(event) => update("perDay", event.target.value)}
                type="number"
                value={form.perDay}
              />
            </label>
          </div>
        ) : null}

        <button
          className="w-full rounded-xl bg-ink px-4 py-2.5 text-sm font-semibold text-canvas transition hover:opacity-90 disabled:opacity-60 dark:bg-white dark:text-slate-900"
          disabled={busy}
          type="submit"
        >
          {busy ? "저장 중…" : "슬롯 등록"}
        </button>

        {message ? (
          <p className={`text-[11px] ${message.kind === "ok" ? "text-accent" : "text-bad"}`}>{message.text}</p>
        ) : null}
      </form>

      <div className="mt-4 flex items-start gap-2 rounded-xl border border-line bg-panel-2 p-3 text-[11px] leading-relaxed text-muted">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
        <p>
          키는 전송 구간(TLS) 밖으로 나오지 않으며, 서버에서 레코드별 DEK 로 암호화한 뒤 마스터 키로 DEK 를 감쌉니다.
          화면·API·감사 로그에는 마스킹 값만 남습니다.
        </p>
      </div>
    </section>
  );
}
