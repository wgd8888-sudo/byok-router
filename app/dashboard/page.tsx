import { SimpleDashboard } from "@/components/simple-dashboard";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "내 보관함 · BYOK Router",
  robots: { index: false, follow: false },
};

export default function DashboardPage() {
  return <SimpleDashboard />;
}
