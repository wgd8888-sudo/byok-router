"use client";

import { Check, CircleAlert, Copy, LoaderCircle, Play, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  buildMarketCallCurl,
  buildMarketCallDraft,
  describeMarketUsage,
  formatMarketCallBody,
  type MarketCallResponseView,
  type MarketMethod,
} from "@/src/lib/market-call";

export interface CallableListing {
  id: string;
  name: string;
  method: MarketMethod;
  freeDailyLimit: number;
  creditsPerCall: number;
}

const DEFAULT_ORIGIN = "https://byok-router.vercel.app";

const inputClass =
  "w-full rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-[11px] outline-none transition focus:border-accent/60 focus:ring-2 focus:ring-accent/20";

interface CallResult {
  status: number;
  ok: boolean;
  body: string;
  usageText: string | null;
  message: string | null;
}

/**
 * `/market` 목록에서 API 를 바로 시험 호출하는 패널.
 * 서버의 `POST /api/v1/market/{id}/call` 을 그대로 쓰고, 응답 상태·본문·무료 잔여를 보여 준다.
 */
export function MarketCallPanel({
  listing,
  signedIn,
  onCalled,
}: {
  listing: CallableListing;
  signedIn: boolean | null;
  /** 호출이 끝난 뒤(성공·실패 모두) 기록 패널을 새로 읽게 한다. */
  onCalled?: () => void;
}) {
  const [path, setPath] = useState("");
  const [query, setQuery] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [result, setResult] = useState<CallResult | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);

  useEffect(() => {
    if (typeof window !== "undefined") setOrigin(window.location.origin);
  }, []);

  const draft = useMemo(
    () => buildMarketCallDraft({ path, query, bodyText, method: listing.method }),
    [path, query, bodyText, listing.method],
  );

  const curl = useMemo(
    () =>
      buildMarketCallCurl({
        origin,
        listingId: listing.id,
        method: listing.method,
        draft: draft.ok ? draft.draft : { path: "", query: "" },
      }),
    [origin, listing.id, listing.method, draft],
  );

  async function call() {
    setInputError(null);
    setResult(null);
    if (!draft.ok) {
      setInputError(draft.message);
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/v1/market/${listing.id}/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draft.draft),
      });
      const text = await response.text();
      let parsed: MarketCallResponseView | null = null;
      try {
        parsed = text ? (JSON.parse(text) as MarketCallResponseView) : null;
      } catch {
        parsed = null;
      }
      setResult({
        status: response.status,
        ok: response.ok && parsed?.ok !== false,
        body: formatMarketCallBody(text),
        usageText: describeMarketUsage(parsed?.usage, listing.freeDailyLimit),
        message:
          parsed && typeof parsed.error?.message === "string"
            ? parsed.error.message
            : response.status === 401
              ? "로그인이 필요합니다."
              : null,
      });
    } catch {
      setResult({ status: 0, ok: false, body: "(응답 없음)", usageText: null, message: "네트워크 오류로 호출하지 못했습니다." });
    } finally {
      setBusy(false);
      onCalled?.();
    }
  }

  async function copyCurl() {
    await navigator.clipboard?.writeText(curl).catch(() => null);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  }

  return (
    <div className="mt-3 rounded-xl border border-line bg-panel-2/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="flex items-center gap-1.5 text-[11px] font-semibold">
          <Play className="h-3 w-3 text-accent" /> 호출 시험
        </p>
        <span className="mono rounded-md border border-line bg-panel px-1.5 py-0.5 text-[10px] text-muted">
          등록 메서드 {listing.method}
        </span>
        <span className="text-[10px] text-muted">
          무료 {listing.freeDailyLimit}회/일 · 이후 {listing.creditsPerCall}크레딧/호출
        </span>
      </div>

      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="text-[10px] text-muted">
          경로 (선택)
          <input
            className={`${inputClass} mt-1`}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/v1/hello"
            spellCheck={false}
            value={path}
          />
        </label>
        <label className="text-[10px] text-muted">
          쿼리 (선택)
          <input
            className={`${inputClass} mt-1`}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="q=seoul&limit=3"
            spellCheck={false}
            value={query}
          />
        </label>
      </div>

      {listing.method === "POST" ? (
        <label className="mt-2 block text-[10px] text-muted">
          본문 (JSON, 선택)
          <textarea
            className={`${inputClass} mono mt-1 min-h-[64px]`}
            onChange={(event) => setBodyText(event.target.value)}
            placeholder={'{"text":"안녕"}'}
            spellCheck={false}
            value={bodyText}
          />
        </label>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-emerald-500 to-cyan-600 px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-60"
          disabled={busy || signedIn === false}
          onClick={() => void call()}
          type="button"
        >
          {busy ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
          {busy ? "호출 중…" : "호출"}
        </button>
        <button
          className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[11px] text-muted hover:text-ink"
          onClick={() => void copyCurl()}
          type="button"
        >
          {copied ? <Check className="h-3 w-3 text-accent" /> : <Copy className="h-3 w-3" />}
          {copied ? "복사됨" : "curl 복사"}
        </button>
        {signedIn === false ? <span className="text-[10px] text-muted">로그인하면 바로 호출할 수 있습니다.</span> : null}
      </div>

      {inputError ? (
        <p className="mt-2 flex items-center gap-1.5 rounded-lg border border-bad/30 bg-bad-soft px-2.5 py-1.5 text-[10px] text-bad">
          <CircleAlert className="h-3 w-3" /> {inputError}
        </p>
      ) : null}

      {result ? (
        <div className="mt-2 rounded-lg border border-line bg-canvas p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`mono rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                result.ok ? "bg-accent-soft text-accent" : "bg-bad-soft text-bad"
              }`}
            >
              {result.status === 0 ? "ERR" : `HTTP ${result.status}`}
            </span>
            {result.message ? <span className="text-[10px] text-bad">{result.message}</span> : null}
          </div>
          {result.usageText ? <p className="mono mt-1 text-[10px] text-muted">{result.usageText}</p> : null}
          <pre className="mono mt-1.5 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md bg-panel p-2 text-[10px] leading-relaxed">
            {result.body}
          </pre>
        </div>
      ) : null}

      <details className="mt-2">
        <summary className="flex cursor-pointer items-center gap-1.5 text-[10px] text-muted hover:text-ink">
          <Terminal className="h-3 w-3" /> 터미널에서 호출하기 (curl)
        </summary>
        <pre className="mono mt-1.5 overflow-x-auto rounded-md bg-canvas p-2 text-[10px] leading-relaxed">
          {curl}
        </pre>
        <p className="mt-1 text-[10px] text-muted">
          `cookies.txt` 자리에 로그인 세션 쿠키(`byok_user_session`)를 넣으면 됩니다. 키는 서버에만 있고 응답에 실리지 않습니다.
        </p>
      </details>
    </div>
  );
}
