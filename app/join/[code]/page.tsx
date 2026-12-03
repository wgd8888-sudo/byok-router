import { JoinShare } from "@/components/join-share";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "공유 초대 — BYOK Router",
  robots: { index: false, follow: false },
};

export default async function JoinPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <JoinShare code={code} />;
}
