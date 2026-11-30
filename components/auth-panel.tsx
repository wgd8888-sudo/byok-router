"use client";

import { CircleAlert, LoaderCircle, Lock, Mail, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  describeAuthError,
  exchangeIdToken,
  resetPassword,
  signInWithEmail,
  signInWithGoogle,
  signUpWithEmail,
} from "@/src/lib/firebase-client";

type Mode = "email" | "google" | "admin";

interface AuthPanelProps {
  adminLoginAvailable: boolean;
  firebaseAvailable: boolean;
  next?: string;
}

const inputClass =
  "w-full rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-sm outline-none transition focus:border-accent/60 focus:ring-2 focus:ring-accent/20";

export function AuthPanel({ adminLoginAvailable, firebaseAvailable, next = "/dashboard" }: AuthPanelProps) {
  const [mode, setMode] = useState<Mode>(firebaseAvailable ? "email" : "admin");
  const [signup, setSignup] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    setNotice(null);
  }, [mode, signup]);

  function go() {
    window.location.href = next.startsWith("/") ? next : "/dashboard";
  }

  async function submitEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const user = signup ? await signUpWithEmail(email.trim(), password) : await signInWithEmail(email.trim(), password);
      const exchanged = await exchangeIdToken(user);
      if (!exchanged.ok) {
        setError(exchanged.message ?? "세션을 만들지 못했습니다.");
        return;
      }
      go();
    } catch (cause) {
      setError(describeAuthError(cause).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitGoogle() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const user = await signInWithGoogle();
      const exchanged = await exchangeIdToken(user);
      if (!exchanged.ok) {
        setError(exchanged.message ?? "세션을 만들지 못했습니다.");
        return;
      }
      go();
    } catch (cause) {
      setError(describeAuthError(cause).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitAdmin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: adminPassword }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(data?.error?.message ?? "비밀번호가 올바르지 않습니다.");
        return;
      }
      setAdminPassword("");
      go();
    } catch {
      setError("서버에 연결하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  async function handleReset() {
    if (!email.trim()) {
      setError("비밀번호를 재설정할 이메일을 먼저 입력하세요.");
      return;
    }
    try {
      await resetPassword(email.trim());
      setNotice("재설정 메일을 보냈습니다. 메일함을 확인하세요.");
    } catch (cause) {
      setError(describeAuthError(cause).message);
    }
  }

  const tabs: Array<{ id: Mode; label: string; show: boolean }> = [
    { id: "email", label: "이메일", show: firebaseAvailable },
    { id: "google", label: "Google", show: firebaseAvailable },
    { id: "admin", label: "관리자", show: adminLoginAvailable },
  ];

  return (
    <div className="w-full max-w-md">
      <div className="overflow-hidden rounded-3xl border border-line bg-panel shadow-[0_30px_80px_-60px_rgba(15,23,42,0.55)]">
        <div className="relative border-b border-line bg-panel-2/70 px-6 py-6">
          <div className="grid-backdrop pointer-events-none absolute inset-0" />
          <div className="relative space-y-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent-soft px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-accent">
              <ShieldCheck className="h-3 w-3" /> byok router
            </span>
            <h1 className="text-xl font-bold tracking-tight">키 보관함에 로그인</h1>
            <p className="text-xs leading-relaxed text-muted">
              로그인하면 내 키·한도·공유 설정이 계정별로 따로 보관됩니다.
            </p>
          </div>
        </div>

        <div className="flex gap-1 border-b border-line bg-panel-2/40 px-4 pt-3">
          {tabs
            .filter((tab) => tab.show)
            .map((tab) => (
              <button
                className={`rounded-t-lg px-3.5 py-2 text-xs font-semibold transition ${
                  mode === tab.id ? "bg-panel text-ink shadow-[0_-1px_0_0_var(--line)]" : "text-muted hover:text-ink"
                }`}
                key={tab.id}
                onClick={() => setMode(tab.id)}
                type="button"
              >
                {tab.label}
              </button>
            ))}
        </div>

        <div className="space-y-4 px-6 py-6">
          {mode === "email" ? (
            <form className="space-y-3" onSubmit={submitEmail}>
              <label className="block text-xs font-medium text-muted" htmlFor="auth-email">
                이메일
              </label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                <input
                  autoComplete="email"
                  className={`${inputClass} pl-9`}
                  id="auth-email"
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="you@example.com"
                  required
                  type="email"
                  value={email}
                />
              </div>
              <label className="block text-xs font-medium text-muted" htmlFor="auth-password">
                비밀번호 {signup ? "(6자 이상)" : ""}
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                <input
                  autoComplete={signup ? "new-password" : "current-password"}
                  className={`${inputClass} pl-9`}
                  id="auth-password"
                  minLength={6}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="••••••••"
                  required
                  type="password"
                  value={password}
                />
              </div>
              <button
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:brightness-110 disabled:opacity-60"
                disabled={busy}
                type="submit"
              >
                {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                {busy ? "처리 중…" : signup ? "회원가입" : "로그인"}
              </button>
              <div className="flex items-center justify-between text-[11px] text-muted">
                <button className="underline decoration-dotted underline-offset-4 hover:text-ink" onClick={() => setSignup((v) => !v)} type="button">
                  {signup ? "이미 계정이 있어요 → 로그인" : "처음이에요 → 회원가입"}
                </button>
                <button className="hover:text-ink" onClick={() => void handleReset()} type="button">
                  비밀번호 재설정
                </button>
              </div>
            </form>
          ) : null}

          {mode === "google" ? (
            <div className="space-y-3">
              <p className="text-xs leading-relaxed text-muted">
                Google 계정으로 한 번에 시작합니다. 별도 비밀번호를 만들지 않아도 됩니다.
              </p>
              <button
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-panel px-4 py-2.5 text-sm font-semibold text-ink transition hover:border-accent/40 disabled:opacity-60"
                disabled={busy}
                onClick={() => void submitGoogle()}
                type="button"
              >
                {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <GoogleMark />}
                Google 계정으로 계속
              </button>
            </div>
          ) : null}

          {mode === "admin" ? (
            <form className="space-y-3" onSubmit={submitAdmin}>
              <p className="text-xs leading-relaxed text-muted">
                운영자용입니다. 슬롯·감사 로그 전체를 관리하는 관리자 세션으로 들어갑니다.
              </p>
              <label className="block text-xs font-medium text-muted" htmlFor="auth-admin">
                관리자 비밀번호
              </label>
              <input
                autoComplete="current-password"
                className={inputClass}
                id="auth-admin"
                onChange={(event) => setAdminPassword(event.target.value)}
                placeholder="관리자 비밀번호"
                type="password"
                value={adminPassword}
              />
              <button
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-ink px-4 py-2.5 text-sm font-semibold text-canvas transition hover:opacity-90 disabled:opacity-60"
                disabled={busy || adminPassword.length === 0}
                type="submit"
              >
                {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
                관리자로 로그인
              </button>
            </form>
          ) : null}

          {error ? (
            <p className="flex items-start gap-2 rounded-xl border border-bad/30 bg-bad-soft px-3 py-2 text-[11px] leading-relaxed text-bad">
              <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
            </p>
          ) : null}
          {notice ? (
            <p className="rounded-xl border border-accent/30 bg-accent-soft px-3 py-2 text-[11px] text-accent">{notice}</p>
          ) : null}
        </div>
      </div>

      <p className="mt-4 text-center text-[11px] leading-relaxed text-muted">
        키는 서버에서 봉투 암호화로 보관하고, 로그인 세션은 HttpOnly 쿠키로만 유지합니다.{" "}
        <Link className="underline decoration-dotted underline-offset-4 hover:text-ink" href="/">
          처음 화면으로
        </Link>
      </p>
    </div>
  );
}

function GoogleMark() {
  return (
    <svg aria-hidden="true" height="16" viewBox="0 0 48 48" width="16">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
