import { JoinShare } from "@/components/join-share";

export const dynamic = "force-dynamic";

export default async function JoinPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <JoinShare code={code} />;
}
