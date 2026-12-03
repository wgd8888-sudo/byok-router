import { ImageResponse } from "next/og";
import { OG_IMAGE_HEIGHT, OG_IMAGE_WIDTH, SITE_VERSION } from "@/src/lib/site";

/**
 * 공개 페이지 공통 OG 이미지(1200×630). `/og` 로 한 번 만들어 두고 모든 페이지 메타가 같은 주소를 가리킨다.
 * (파일 규약 `app/opengraph-image.tsx` 는 `/` 에만 붙고 하위 페이지에는 붙지 않아 라우트로 옮겼다.)
 *
 * 기본 번들 폰트(Geist)는 라틴 문자만 담고 있어 한글이 깨진다. 한글 폰트를 저장소에 넣으면
 * 수 MB 가 되므로, 이미지는 영문 브랜드 문구로만 그리고 제목·설명은 메타데이터(한글)로 전달한다.
 */
export const dynamic = "force-static";

const chips = ["AI", "Maps", "Public data", "Search", "Custom REST"];

export async function GET() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "64px 76px",
          background: "linear-gradient(135deg, #04140f 0%, #071a2b 58%, #062b33 100%)",
          color: "#ecfdf5",
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", alignItems: "center" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 76,
              height: 76,
              borderRadius: 20,
              background: "linear-gradient(135deg, #34d399 0%, #06b6d4 100%)",
              color: "#04231a",
              fontSize: 42,
              fontWeight: 700,
            }}
          >
            B
          </div>
          <div style={{ display: "flex", flexDirection: "column", marginLeft: 22 }}>
            <div style={{ display: "flex", fontSize: 38, fontWeight: 700, letterSpacing: -0.5 }}>BYOK Router</div>
            <div style={{ display: "flex", fontSize: 22, color: "#5eead4", marginTop: 2 }}>
              one encrypted home for API keys
            </div>
          </div>
          <div style={{ display: "flex", marginLeft: "auto", fontSize: 24, color: "#94a3b8" }}>v{SITE_VERSION}</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", fontSize: 82, fontWeight: 700, lineHeight: 1.08, letterSpacing: -2 }}>
            Every API key,
          </div>
          <div style={{ display: "flex", fontSize: 82, fontWeight: 700, lineHeight: 1.08, letterSpacing: -2 }}>
            <span style={{ color: "#34d399" }}>one safe place.</span>
          </div>
          <div style={{ display: "flex", fontSize: 30, color: "#bae6fd", marginTop: 22 }}>
            Encrypted at rest · auto-routed by remaining quota · free to start
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center" }}>
          {chips.map((chip) => (
            <div
              key={chip}
              style={{
                display: "flex",
                marginRight: 12,
                padding: "10px 18px",
                borderRadius: 999,
                border: "1px solid rgba(94, 234, 212, 0.35)",
                backgroundColor: "rgba(13, 148, 136, 0.14)",
                color: "#ccfbf1",
                fontSize: 24,
              }}
            >
              {chip}
            </div>
          ))}
          <div style={{ display: "flex", marginLeft: "auto", fontSize: 24, color: "#94a3b8" }}>
            byok-router.vercel.app
          </div>
        </div>
      </div>
    ),
    {
      width: OG_IMAGE_WIDTH,
      height: OG_IMAGE_HEIGHT,
      headers: {
        // 해시가 고정된 정적 이미지 — CDN·브라우저 캐시를 오래 허용한다.
        "Cache-Control": "public, max-age=86400, s-maxage=604800, immutable",
      },
    },
  );
}
