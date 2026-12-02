import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Analytics } from "@vercel/analytics/next";
import { SiteHeader } from "@/components/site-header";
import "./globals.css";

export const metadata: Metadata = {
  title: "BYOK Router — 내 API 키를 안전하게 모아 쓰는 곳",
  description:
    "AI·지도·공공데이터·검색·커스텀 REST API 키를 한 곳에 암호화해 보관하고, 남은 한도에 따라 자동 라우팅합니다. 팀 공유와 합법적 API 마켓까지. 무료로 시작합니다.",
  metadataBase: new URL("https://github.com/wgd8888-sudo/byok-router"),
  openGraph: {
    title: "BYOK Router — 내 API 키를 안전하게 모아 쓰는 곳",
    description: "Envelope-encrypted BYOK router with adaptive quota failover and one-click kill switch.",
    type: "website",
  },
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
              BYOK Router <span className="mono">v0.2.0</span> · 무료 인프라(Vercel Hobby + Firebase Spark) · 타사 키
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
