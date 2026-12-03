import { describe, expect, it } from "vitest";
import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import { absoluteUrl, pageMetadata, SITE_URL } from "./site";
import { jsonLdScriptContent, softwareApplicationJsonLd } from "./structured-data";

describe("site metadata", () => {
  it("경로를 사이트 절대 URL 로 만든다", () => {
    expect(absoluteUrl("/")).toBe("https://byok-router.vercel.app/");
    expect(absoluteUrl("/market")).toBe("https://byok-router.vercel.app/market");
    expect(absoluteUrl("architecture")).toBe("https://byok-router.vercel.app/architecture");
  });

  it("페이지 메타에 canonical·og:url·twitter 카드를 넣는다", () => {
    const metadata = pageMetadata({
      title: "API 마켓 — BYOK Router",
      description: "무료 한도와 크레딧으로 공개하는 API 마켓",
      path: "/market",
    });
    expect(metadata.title).toBe("API 마켓 — BYOK Router");
    expect(metadata.alternates?.canonical).toBe("/market");
    expect(metadata.openGraph).toMatchObject({
      url: "/market",
      siteName: "BYOK Router",
      locale: "ko_KR",
      type: "website",
      title: "API 마켓 — BYOK Router",
    });
    expect(metadata.twitter).toMatchObject({ card: "summary_large_image" });
    const images = (metadata.openGraph as { images?: Array<{ url: string }> }).images;
    expect(images?.[0]?.url).toBe("https://byok-router.vercel.app/og");
    expect(metadata.twitter).toMatchObject({ images: ["https://byok-router.vercel.app/og"] });
  });

  it("구조화 데이터는 실제 무료 플랜만 적고, 스크립트 종료 문자를 이스케이프한다", () => {
    const data = softwareApplicationJsonLd();
    expect(data).toMatchObject({
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name: "BYOK Router",
      applicationCategory: "DeveloperApplication",
      url: SITE_URL,
      isAccessibleForFree: true,
    });
    expect(data.offers).toMatchObject({ price: "0", priceCurrency: "KRW" });
    expect(data.featureList.length).toBeGreaterThanOrEqual(4);
    // 평점처럼 확인할 수 없는 값은 넣지 않는다.
    expect(JSON.stringify(data)).not.toContain("aggregateRating");

    const script = jsonLdScriptContent({ ...data, description: "닫는 태그 </script> 방지" });
    expect(script).toContain("\\u003c/script");
    expect(script).not.toContain("</script");
    expect(JSON.parse(script)).toMatchObject({ "@type": "SoftwareApplication" });
  });
});

describe("robots.txt", () => {
  it("공개 페이지는 열고 API·개인 화면·초대 코드는 닫는다", () => {
    const result = robots();
    expect(result.sitemap).toBe(`${SITE_URL}/sitemap.xml`);
    expect(result.host).toBe(SITE_URL);
    const rule = Array.isArray(result.rules) ? result.rules[0] : result.rules;
    expect(rule.userAgent).toBe("*");
    expect(rule.allow).toBe("/");
    expect(rule.disallow).toEqual(expect.arrayContaining(["/api/", "/dashboard", "/console", "/join/"]));
  });
});

describe("sitemap.xml", () => {
  it("공개 페이지의 절대 URL 만 중복 없이 담는다", () => {
    const entries = sitemap();
    const urls = entries.map((entry) => entry.url);
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls).toEqual(
      expect.arrayContaining([
        "https://byok-router.vercel.app/",
        "https://byok-router.vercel.app/market",
        "https://byok-router.vercel.app/architecture",
        "https://byok-router.vercel.app/roadmap",
      ]),
    );
    for (const url of urls) {
      expect(url.startsWith(`${SITE_URL}/`) || url === `${SITE_URL}/`).toBe(true);
    }
    expect(urls.some((url) => url.includes("/dashboard") || url.includes("/console") || url.includes("/api/"))).toBe(
      false,
    );
  });
});
