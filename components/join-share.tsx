"use client";

import { CircleAlert, CircleCheck, LoaderCircle, Users } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

interface JoinResult {
  joined: boolean;
  invite: {
    label: string;
    categories: string[];
    perDayCalls: number;
    expiresAt: string;
    slotIds: number | "all";
  };
  usage: { used: number; limit: number; remaining: number };
  endpoint: string;
}

export function JoinShare({ code }: { code: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<JoinResult | null>(null);

  async function join() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/share/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = (await response.json().catch(() => null)) as (JoinResult & { error?: { message?: string } }) | null;
      if (!response.ok) {
        setError(data?.error?.message ?? "초대를 등록하지 못했습니다.");
        return;
      }
      setResult(data);
    } catch {
      setError("네트워크 오류로 등록하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-lg flex-col justify-center px-5 py-12">
      <div className="rounded-3xl border border-line bg-panel p-6">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-accent">
          <Users className="h-3 w-3" /> 팀 초대
        </span>
        <h1 className="mt-3 text-lg font-bold tracking-tight">공유된 키에 참여하기</h1>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          초대 코드로 소유자의 API 슬롯을 정해진 한도 안에서 사용할 수 있습니다. 코드는 내 계정에만 연결됩니다.
        </p>

        <p className="mono mt-4 truncate rounded-lg border border-line bg-panel-2 px-3 py-2 text-[11px] text-muted">{code}</p>

        {result ? (
          <div className="mt-4 space-y-2 rounded-xl border border-accent/30 bg-accent-soft p-4 text-[11px] text-accent">
            <p className="flex items-center gap-1.5 font-semibold">
              <CircleCheck className="h-3.5 w-3.5" /> 참여 완료 · {result.invite.label}
            </p>
            <p>허용 범주: {result.invite.categories.length ? result.invite.categories.join(", ") : "전체"}</p>
            <p>
              오늘 사용 {result.usage.used}/{result.invite.perDayCalls}회 · 만료 {result.invite.expiresAt.slice(0, 10)}
            </p>
            <p className="mono break-all pt-1 text-[10px] text-ink">POST {result.endpoint}</p>
          </div>
        ) : (
          <button
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
            disabled={busy}
            onClick={() => void join()}
            type="button"
          >
            {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Users className="h-4 w-4" />}
            이 초대에 참여하기
          </button>
        )}

        {error ? (
          <p className="mt-3 flex items-start gap-2 rounded-xl border border-bad/30 bg-bad-soft px-3 py-2 text-[11px] text-bad">
            <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
          </p>
        ) : null}

        <p className="mt-4 text-center text-[11px] text-muted">
          로그인이 필요합니다.{" "}
          <Link className="text-accent underline decoration-dotted underline-offset-4" href="/login">
            로그인 화면으로
          </Link>
        </p>
      </div>
    </div>
  );
}
