import type { MetadataRoute } from "next";
import { absoluteUrl } from "@/src/lib/site";

/**
 * sitemap.xml — 검색에 노출할 공개 페이지만 담는다.
 * (개인 화면 `/dashboard`·`/console`, 인증 `/login`, 초대 코드 `/join/<code>`, API 경로는 제외)
 * 마켓 목록은 처음에는 비어 있을 수 있고 검색 노출 가치가 낮아 페이지 자체만 넣는다.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date();
  return [
    {
      url: absoluteUrl("/"),
      lastModified,
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: absoluteUrl("/market"),
      lastModified,
      changeFrequency: "daily",
      priority: 0.8,
    },
    {
      url: absoluteUrl("/architecture"),
      lastModified,
      changeFrequency: "monthly",
      priority: 0.6,
    },
    {
      url: absoluteUrl("/roadmap"),
      lastModified,
      changeFrequency: "monthly",
      priority: 0.5,
    },
  ];
}
