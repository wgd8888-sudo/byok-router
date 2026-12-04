"use client";

import { History, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type { MarketCallHistoryEntry } from "@/src/lib/market-history";

function timeLabel(calledAt: number): string {
  if (!Number.isFinite(calledAt) || calledAt <= 0) return "—";
  return new Date(calledAt).toLocaleString("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * `/market` 의 "내 최근 호출 기록" 패널.
 * 호출 시험 패널이 호출을 마치면 `revision` 이 올라가 목록을 다시 읽는다.
 */
export function MarketHistoryPanel({ signedIn, revision }: { signedIn: boolean | null; revision: number }) {
  const [entries, setEntries] = useState<MarketCallHistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (signedIn !== true) {
      setEntries([]);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const response = await fetch("/api/market/history?limit=10", { cache: "no-store" });
        const data = (await response.json().catch(() => null)) as { entries?: MarketCallHistoryEntry[] } | null;
        if (cancelled) return;
        if (!response.ok) {
          setError("기록을 불러오지 못했습니다.");
          return;
        }
        setEntries(Array.isArray(data?.entries) ? data.entries : []);
        setError(null);
      } catch {
        if (!cancelled) setError("기록을 불러오지 못했습니다.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [signedIn, revision]);

  return (
    <div className="rounded-3xl border border-line bg-panel p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <History className="h-4 w-4 text-accent" /> 내 최근 호출 기록
      </h2>

      {signedIn === false ? (
        <p className="mt-2 text-[11px] text-muted">로그인하면 내가 호출한 기록을 볼 수 있습니다.</p>
      ) : loading ? (
        <p className="mt-2 flex items-center gap-2 text-[11px] text-muted">
          <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> 불러오는 중…
        </p>
      ) : error ? (
        <p className="mt-2 text-[11px] text-bad">{error}</p>
      ) : entries.length === 0 ? (
        <p className="mt-2 text-[11px] text-muted">
          아직 호출 기록이 없습니다. 왼쪽 목록에서 &ldquo;호출 시험&rdquo;을 눌러 보세요.
        </p>
      ) : (
        <ul className="mt-3 space-y-1.5">
          {entries.map((entry, index) => (
            <li
              className="rounded-xl border border-line bg-panel-2 p-2.5"
              key={`${entry.listingId}-${entry.calledAt}-${index}`}
            >
              <div className="flex items-center gap-2">
                <span
                  className={`mono shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                    isSuccess(entry.status) ? "bg-accent-soft text-accent" : "bg-bad-soft text-bad"
                  }`}
                >
                  {entry.status === 0 ? "실패" : `HTTP ${entry.status}`}
                </span>
                <p className="truncate text-[11px] font-semibold">{entry.listingName || entry.listingId}</p>
                <span className="ml-auto shrink-0 text-[10px] text-muted">{timeLabel(entry.calledAt)}</span>
              </div>
              <div className="mt-1 flex items-center gap-2 text-[10px] text-muted">
                <span className="mono truncate">
                  {entry.method} {entry.path || "/"}
                </span>
                <span className="ml-auto shrink-0">{entry.usedFree ? "무료" : `${entry.creditsCharged}크레딧`}</span>
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="mt-2 text-[10px] text-muted">
        최근 25건까지 남기며 경로·상태·집계만 저장합니다. 본문·쿼리·API 키는 저장하지 않습니다.
      </p>
    </div>
  );
}
