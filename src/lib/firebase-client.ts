"use client";

/**
 * 브라우저 Firebase Auth 래퍼.
 *
 * - 설정값은 `NEXT_PUBLIC_FIREBASE_*` 에서 읽고, 없으면 프로젝트 공개 설정으로 대체한다.
 *   Firebase 웹 설정은 비밀값이 아니라 앱 식별자다(모든 Firebase 앱 번들에 그대로 들어간다).
 * - 로그인 성공 후 ID 토큰을 `/api/auth/firebase` 로 보내 HttpOnly 세션 쿠키로 교환한다.
 *   토큰은 localStorage 에 남기지 않는다.
 */
import { getApps, initializeApp, type FirebaseApp } from "firebase/app";
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  onIdTokenChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  type Auth,
  type User,
} from "firebase/auth";

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

/** 공개 식별자(비밀 아님). 환경변수가 없어도 동작하게 하는 기본값. */
const FALLBACK: FirebaseClientConfig = {
  apiKey: "AIzaSyBYPn9DEGiTdwsxct4hYd8e1bJbpM-Rzkw",
  authDomain: "byok-router.firebaseapp.com",
  projectId: "byok-router",
  storageBucket: "byok-router.firebasestorage.app",
  messagingSenderId: "769111836845",
  appId: "1:769111836845:web:4fcfe260f88e8907f0de24",
};

export function firebaseClientConfig(): FirebaseClientConfig {
  return {
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || FALLBACK.apiKey,
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || FALLBACK.authDomain,
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || FALLBACK.projectId,
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || FALLBACK.storageBucket,
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || FALLBACK.messagingSenderId,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || FALLBACK.appId,
  };
}

let app: FirebaseApp | null = null;
let auth: Auth | null = null;

function getClientAuth(): Auth {
  if (auth) return auth;
  if (!app) {
    app = getApps()[0] ?? initializeApp(firebaseClientConfig());
  }
  auth = getAuth(app);
  return auth;
}

export type AuthErrorCode =
  | "email_in_use"
  | "invalid_email"
  | "weak_password"
  | "wrong_credentials"
  | "too_many_requests"
  | "popup_closed"
  | "popup_blocked"
  | "network"
  | "unknown";

export function describeAuthError(error: unknown): { code: AuthErrorCode; message: string } {
  const raw = (error as { code?: string } | null)?.code ?? "";
  switch (raw) {
    case "auth/email-already-in-use":
      return { code: "email_in_use", message: "이미 가입된 이메일입니다. 로그인으로 진행하세요." };
    case "auth/invalid-email":
      return { code: "invalid_email", message: "이메일 형식이 올바르지 않습니다." };
    case "auth/weak-password":
      return { code: "weak_password", message: "비밀번호는 6자 이상이어야 합니다." };
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return { code: "wrong_credentials", message: "이메일 또는 비밀번호가 올바르지 않습니다." };
    case "auth/too-many-requests":
      return { code: "too_many_requests", message: "시도가 너무 많습니다. 잠시 후 다시 시도하세요." };
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return { code: "popup_closed", message: "로그인 창이 닫혔습니다." };
    case "auth/popup-blocked":
      return { code: "popup_blocked", message: "팝업이 차단되었습니다. 브라우저 설정을 확인해 주세요." };
    case "auth/network-request-failed":
      return { code: "network", message: "네트워크 오류입니다. 잠시 후 다시 시도하세요." };
    default:
      return { code: "unknown", message: "로그인에 실패했습니다. 잠시 후 다시 시도하세요." };
  }
}

export async function signUpWithEmail(email: string, password: string): Promise<User> {
  const credential = await createUserWithEmailAndPassword(getClientAuth(), email, password);
  return credential.user;
}

export async function signInWithEmail(email: string, password: string): Promise<User> {
  const credential = await signInWithEmailAndPassword(getClientAuth(), email, password);
  return credential.user;
}

export async function signInWithGoogle(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const credential = await signInWithPopup(getClientAuth(), provider);
  return credential.user;
}

export async function resetPassword(email: string): Promise<void> {
  await sendPasswordResetEmail(getClientAuth(), email);
}

export async function firebaseSignOutClient(): Promise<void> {
  await firebaseSignOut(getClientAuth());
}

/** Firebase 사용자 → 우리 세션 쿠키. 서버가 ID 토큰을 검증한다. */
export async function exchangeIdToken(user: User): Promise<{ ok: boolean; message?: string }> {
  const idToken = await user.getIdToken();
  const response = await fetch("/api/auth/firebase", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    return { ok: false, message: data?.error?.message ?? "세션을 만들지 못했습니다." };
  }
  return { ok: true };
}

/** 로그인 상태가 바뀔 때마다 세션을 갱신한다(토큰 자동 갱신 포함). */
export function watchAuthState(callback: (user: User | null) => void): () => void {
  try {
    return onIdTokenChanged(getClientAuth(), callback);
  } catch {
    return () => undefined;
  }
}
