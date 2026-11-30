import { authConfig } from "@/src/lib/auth";
import { firebaseWebConfig } from "@/src/lib/firebase-id-token";
import { AuthPanel } from "@/components/auth-panel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "로그인 · BYOK Router",
};

export default function LoginPage() {
  const config = authConfig();
  // Firebase 웹 설정은 클라이언트 기본값이 있어도 되지만, 서버가 알고 있으면 그대로 알려 준다.
  const firebaseAvailable = firebaseWebConfig() !== null || Boolean(process.env.NEXT_PUBLIC_FIREBASE_API_KEY);

  return (
    <div className="mx-auto flex min-h-[75vh] max-w-5xl flex-col items-center justify-center px-5 py-10">
      <AuthPanel adminLoginAvailable={config.locked} firebaseAvailable={firebaseAvailable} />
    </div>
  );
}
