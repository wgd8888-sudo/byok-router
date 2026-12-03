import { MarketBoard } from "@/components/market-board";
import { pageMetadata } from "@/src/lib/site";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata({
  title: "API 마켓 — BYOK Router",
  description:
    "개발자가 직접 만든 API 를 무료 호출 한도와 크레딧으로 공개하는 합법적 마켓. 호출 시험 패널로 바로 확인하고, 결제 정보 없이 후원 링크만 연결합니다.",
  path: "/market",
});

export default function MarketPage() {
  return <MarketBoard />;
}
