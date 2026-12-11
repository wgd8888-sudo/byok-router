/**
 * JSON-LD 구조화 데이터.
 *
 * 실제로 동작하는 기능만 적는다(가격 0원, 카드 등록 없음, 5개 범주 11개 프리셋,
 * 한도 기반 자동 라우팅, 초대 공유, 크레딧 표시 마켓). 평점·수상처럼 확인할 수 없는 값은 넣지 않는다.
 */
import { SITE_DESCRIPTION, SITE_NAME, SITE_URL } from "./site";

export interface SoftwareApplicationJsonLd {
  "@context": "https://schema.org";
  "@type": "SoftwareApplication";
  name: string;
  applicationCategory: string;
  operatingSystem: string;
  url: string;
  description: string;
  inLanguage: string;
  isAccessibleForFree: boolean;
  offers: {
    "@type": "Offer";
    price: string;
    priceCurrency: string;
    description: string;
  };
  featureList: string[];
}

export function softwareApplicationJsonLd(): SoftwareApplicationJsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SITE_NAME,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web",
    url: SITE_URL,
    description: SITE_DESCRIPTION,
    inLanguage: "ko-KR",
    isAccessibleForFree: true,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "KRW",
      description: "무료 플랜 — Vercel Hobby + Firebase Spark 범위, 카드 등록 없음",
    },
    featureList: [
      "API 키 2단 봉투 암호화(AES-256-GCM) 보관, 화면에는 끝 4자리만 표시",
      "남은 한도·오류·Retry-After 를 반영한 자동 라우팅과 쿨다운",
      "AI·지도·공공데이터·검색·커스텀 REST 5개 범주, 11개 프리셋",
      "일일 호출 수·만료일·허용 범주를 묶은 초대 코드 공유",
      "무료 한도와 크레딧을 표시하는 API 마켓(결제 정보 수집 없음)",
    ],
  };
}

export interface MarketItemListJsonLd {
  "@context": "https://schema.org";
  "@type": "ItemList";
  name: string;
  url: string;
  numberOfItems: number;
  itemListOrder: "https://schema.org/ItemListOrderDescending";
  itemListElement: Array<{
    "@type": "ListItem";
    position: number;
    name: string;
    description?: string;
    url?: string;
  }>;
}

/**
 * `/market` 공개 목록의 `ItemList` 구조화 데이터.
 *
 * 서버가 목록을 HTML 에 실어 보내므로(v0.2.11) 크롤러도 항목을 읽을 수 있다.
 * 확인할 수 없는 값(평점·가격)은 넣지 않고, 이름·설명·문서 주소만 적는다.
 */
export function marketListJsonLd(
  listings: ReadonlyArray<{ id: string; name: string; description: string; docsUrl: string | null }>,
): MarketItemListJsonLd {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "BYOK Router 공식 API 마켓",
    url: `${SITE_URL}/market`,
    numberOfItems: listings.length,
    itemListOrder: "https://schema.org/ItemListOrderDescending",
    itemListElement: listings.map((listing, index) => ({
      "@type": "ListItem" as const,
      position: index + 1,
      name: listing.name,
      ...(listing.description ? { description: listing.description.slice(0, 200) } : {}),
      ...(listing.docsUrl && /^https?:\/\//i.test(listing.docsUrl) ? { url: listing.docsUrl } : {}),
    })),
  };
}

/** `<script type="application/ld+json">` 에 넣을 안전한 문자열. `<` 를 이스케이프해 조기 종료를 막는다. */
export function jsonLdScriptContent(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
