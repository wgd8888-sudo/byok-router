import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Analytics } from "@vercel/analytics/next";
import { SiteHeader } from "@/components/site-header";
import {
  OG_IMAGE,
  SITE_DESCRIPTION,
  SITE_KEYWORDS,
  SITE_LOCALE,
  SITE_NAME,
  SITE_TITLE,
  SITE_URL,
  SITE_VERSION,
} from "@/src/lib/site";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  keywords: SITE_KEYWORDS,
  applicationName: SITE_NAME,
  openGraph: {
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    type: "website",
    siteName: SITE_NAME,
    locale: SITE_LOCALE,
    url: "/",
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    images: [OG_IMAGE.url],
  },
  robots: { index: true, follow: true },
};

const themeScript = `
try {
  var stored = localStorage.getItem("byok-theme");
  var dark = stored ? stored === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (dark) document.documentElement.classList.add("dark");
} catch (e) {}
`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh antialiased">
        <SiteHeader />
        <main>{children}</main>
        <footer className="mt-24 border-t border-line">
          <div className="mx-auto flex max-w-6xl flex-col gap-3 px-5 py-10 text-xs text-muted sm:flex-row sm:items-center sm:justify-between">
            <p>
              BYOK Router <span className="mono">v{SITE_VERSION}</span> · 무료 인프라(Vercel Hobby + Firebase Spark) · 타사 키
              풀링·재판매 없음
            </p>
            <p className="mono">
              키 원문은 저장·로그·응답에 남기지 않습니다 ·{" "}
              <a
                className="underline decoration-dotted underline-offset-4 hover:text-ink"
                href="https://github.com/wgd8888-sudo/byok-router"
                rel="noreferrer"
                target="_blank"
              >
                github.com/wgd8888-sudo/byok-router
              </a>
            </p>
          </div>
        </footer>
        {/* Vercel Web Analytics: 쿠키 없이 방문자·페이지뷰만 집계한다(Hobby 무료). */}
        <Analytics />
      </body>
    </html>
  );
}
