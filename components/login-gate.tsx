"use client";

import { CircleAlert, KeyRound, LoaderCircle, Lock, ShieldCheck } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";

interface LoginGateProps {
  onSuccess: () => void;
  secretSource: string;
  ttlSeconds: number;
}

const SECRET_LABEL: Record<string, string> = {
  session_secret: "BYOK_SESSION_SECRET",
  master_key: "BYOK_MASTER_KEY",
  admin_password: "관리자 비밀번호 유도(전용 시크릿 권장)",
  demo: "데모 키",
};

/**
 * 관리자 잠금 화면. `BYOK_ADMIN_PASSWORD` 가 설정된 배포에서만 나타난다.
 * 비밀번호는 HttpOnly 쿠키 세션으로만 교환되고 브라우저 저장소에 남기지 않는다.
 */
export function LoginGate({ onSuccess, secretSource, ttlSeconds }: LoginGateProps) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(data?.error?.message ?? "로그인에 실패했습니다.");
        setPassword("");
        return;
      }
      setPassword("");
      onSuccess();
    } catch {
      setError("서버에 연결하지 못했습니다. 잠시 후 다시 시도하세요.");
    } finally {
      setBusy(false);
    }
  }

  const hours = Math.round((ttlSeconds / 3600) * 10) / 10;

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col justify-center px-5 py-12">
      <div className="overflow-hidden rounded-3xl border border-line bg-panel shadow-[0_30px_80px_-60px_rgba(15,23,42,0.55)]">
        <div className="relative border-b border-line bg-panel-2/70 px-6 py-7">
          <div className="grid-backdrop pointer-events-none absolute inset-0" />
          <div className="relative space-y-3">
            <span className="mono inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-2.5 py-1 text-[10px] uppercase tracking-wider text-accent">
              <Lock className="h-3 w-3" /> admin lock
            </span>
            <h1 className="text-xl font-bold tracking-tight">관리자 로그인</h1>
            <p className="text-xs leading-relaxed text-muted">
              이 배포는 <span className="mono">BYOK_ADMIN_PASSWORD</span> 로 잠겨 있습니다. 비밀번호를 넣으면 슬롯
              관리·시뮬레이터·감사 로그가 열립니다.
            </p>
          </div>
        </div>

        <form className="space-y-3 px-6 py-6" onSubmit={submit}>
          <label className="block text-xs font-medium text-muted" htmlFor="byok-admin-password">
            비밀번호
          </label>
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
            <input
              autoComplete="current-password"
              autoFocus
              className="w-full rounded-xl border border-line bg-canvas px-3 py-2.5 pl-9 text-sm outline-none transition focus:border-accent/60 focus:ring-2 focus:ring-accent/20"
              id="byok-admin-password"
              onChange={(event) => setPassword(event.target.value)}
              placeholder="관리자 비밀번호"
              type="password"
              value={password}
            />
          </div>

          {error ? (
            <p className="flex items-start gap-2 rounded-xl border border-bad/30 bg-bad-soft px-3 py-2 text-[11px] leading-relaxed text-bad">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {error}
            </p>
          ) : null}

          <button
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:brightness-110 disabled:opacity-60"
            disabled={busy || password.length === 0}
            type="submit"
          >
            {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            {busy ? "확인 중…" : "잠금 해제"}
          </button>
        </form>

        <div className="border-t border-line bg-panel-2/40 px-6 py-4 text-[10px] leading-relaxed text-muted">
          세션은 <span className="mono">HMAC-SHA256</span> 서명 쿠키(HttpOnly · SameSite=Lax · Secure)로 {hours}시간
          유지됩니다 · 서명 키: <span className="mono">{SECRET_LABEL[secretSource] ?? secretSource}</span>
        </div>
      </div>

      <p className="mt-4 text-center text-[11px] text-muted">
        잠금을 끄려면 서버 환경변수 <span className="mono">BYOK_ADMIN_PASSWORD</span> 를 비우세요(로컬 데모 모드).
      </p>
    </div>
  );
}
