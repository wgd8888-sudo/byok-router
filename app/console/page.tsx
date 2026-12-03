import { Dashboard } from "@/components/dashboard";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "고급 콘솔 · BYOK Router",
  robots: { index: false, follow: false },
};

export default function ConsolePage() {
  return <Dashboard />;
}
