import { Suspense } from "react";
import { MarketBoard } from "@/components/market-board";
import { sharedListingsLoader } from "@/src/lib/market-data-cache";
import { loadPublicListingsForPage } from "@/src/lib/market-page";
import { pageMetadata } from "@/src/lib/site";
import { jsonLdScriptContent, marketListJsonLd } from "@/src/lib/structured-data";

export const dynamic = "force-dynamic";

export const metadata = pageMetadata({
  title: "API 마켓 — BYOK Router",
  description:
    "개발자가 직접 만든 API 를 무료 호출 한도와 크레딧으로 공개하는 합법적 마켓. 호출 시험 패널로 바로 확인하고, 결제 정보 없이 후원 링크만 연결합니다.",
  path: "/market",
});

function MarketSkeleton() {
  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 pt-8" data-testid="market-skeleton">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">공식 API 공유 마켓</p>
      <h1 className="mt-1 text-2xl font-bold tracking-tight">내가 만든 API를 필요한 사람에게</h1>
      <div className="mt-6 grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-3">
          <div className="h-5 w-40 animate-pulse rounded bg-panel-2" />
          <div className="h-20 animate-pulse rounded-2xl border border-line bg-panel" />
          <div className="h-28 animate-pulse rounded-2xl border border-line bg-panel" />
        </div>
        <div className="h-40 animate-pulse rounded-3xl border border-line bg-panel" />
      </div>
    </div>
  );
}

/**
 * 목록을 서버에서 읽어 첫 HTML 에 싣는다. 스트리밍(Suspense)이라 제목·뼈대는 먼저 보이고
 * 목록은 저장소 응답이 오는 대로 채워진다. 공개 필드만 실린다(`publicListing`).
 */
async function MarketWithInitialData() {
  // 인스턴스 간 데이터 캐시를 먼저 보고, 없거나 실패하면 프로세스 캐시로 폴백한다.
  const initial = await loadPublicListingsForPage({ shared: sharedListingsLoader });
  return (
    <>
      {initial.listings.length > 0 ? (
        <script
          dangerouslySetInnerHTML={{ __html: jsonLdScriptContent(marketListJsonLd(initial.listings)) }}
          type="application/ld+json"
        />
      ) : null}
      <MarketBoard initial={initial} />
    </>
  );
}

export default function MarketPage() {
  return (
    <Suspense fallback={<MarketSkeleton />}>
      <MarketWithInitialData />
    </Suspense>
  );
}
