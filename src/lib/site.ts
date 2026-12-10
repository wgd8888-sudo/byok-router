/**
 * 사이트 공통 메타 정보.
 *
 * 한 곳에서만 주소·이름·버전을 정의해 `canonical`·OG·sitemap·health 응답이 서로 어긋나지 않게 한다.
 * (이전에는 `metadataBase` 가 GitHub 저장소 주소라 canonical/OG 가 엉뚱한 곳을 가리켰다.)
 */
import type { Metadata } from "next";

export const SITE_URL = "https://byok-router.vercel.app";
export const SITE_NAME = "BYOK Router";
export const SITE_VERSION = "0.2.10";
export const SITE_LOCALE = "ko_KR";

export const SITE_TITLE = "BYOK Router — 내 API 키를 안전하게 모아 쓰는 곳";

export const SITE_DESCRIPTION =
  "AI·지도·공공데이터·검색·커스텀 REST API 키를 한 곳에 암호화해 보관하고, 남은 한도에 따라 자동 라우팅합니다. 팀 공유와 합법적 API 마켓까지. 카드 등록 없이 무료로 시작합니다.";

export const OG_IMAGE_PATH = "/og";
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;
export const OG_IMAGE_ALT = "BYOK Router — every API key in one encrypted place";

/** 모든 공개 페이지가 같은 OG 이미지(`/og`)를 가리킨다. */
export const OG_IMAGE = {
  url: `${SITE_URL}${OG_IMAGE_PATH}`,
  width: OG_IMAGE_WIDTH,
  height: OG_IMAGE_HEIGHT,
  alt: OG_IMAGE_ALT,
  type: "image/png",
} as const;

export const SITE_KEYWORDS = [
  "BYOK",
  "API 키 관리",
  "API 키 라우터",
  "LLM API 게이트웨이",
  "OpenAI API 키",
  "Claude API 키",
  "Gemini API 키",
  "공공데이터 API",
  "API 마켓",
];

/** 사이트 안의 경로를 절대 URL 로 만든다(canonical·OG·sitemap 용). */
export function absoluteUrl(path = "/"): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return new URL(normalized, SITE_URL).toString();
}

interface PageMetadataInput {
  /** 전체 문서 제목(기존 페이지들이 "… · BYOK Router" 형식을 그대로 쓴다). */
  title: string;
  description: string;
  /** 사이트 안 경로. canonical 과 og:url 이 된다. */
  path: string;
}

/**
 * 공개 페이지 공통 메타데이터. OG 이미지는 `/og` 라우트(1200×630)를 모든 페이지가 같이 쓴다.
 */
export function pageMetadata({ title, description, path }: PageMetadataInput): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      title,
      description,
      url: path,
      siteName: SITE_NAME,
      type: "website",
      locale: SITE_LOCALE,
      images: [OG_IMAGE],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [OG_IMAGE.url],
    },
  };
}
