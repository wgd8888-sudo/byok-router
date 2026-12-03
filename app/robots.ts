import type { MetadataRoute } from "next";
import { SITE_URL } from "@/src/lib/site";

/**
 * robots.txt — 공개 페이지는 열고, API·개인 화면·초대 코드 화면은 닫는다.
 * 초대 코드(/join/<code>)는 추측·수집되면 안 되므로 색인에서 제외한다.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api/", "/dashboard", "/console", "/join/"],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
