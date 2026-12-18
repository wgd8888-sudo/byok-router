import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProxyStatsTrend } from "../components/proxy-stats-trend";

/** 오늘·어제·그제(UTC) — 추이 창이 실제 날짜 기준이라 날짜를 계산해 쓴다. */
function dayKeyBefore(days: number): string {
  const base = new Date();
  base.setUTCDate(base.getUTCDate() - days);
  return base.toISOString().slice(0, 10);
}

function render(rows: Parameters<typeof ProxyStatsTrend>[0]["rows"], days = 7): string {
  return renderToStaticMarkup(createElement(ProxyStatsTrend, { rows, days }));
}

describe("ProxyStatsTrend — 실제 렌더(SVG·전일 대비 배지)", () => {
  it("3일 데이터면 지표별 SVG 스파크라인과 전일 대비 배지를 그린다", () => {
    const html = render([
      { dayKey: dayKeyBefore(2), calls: 4, success: 2, attempts: 6, fallbacks: 1, latencyMsAvg: 400 },
      { dayKey: dayKeyBefore(1), calls: 6, success: 6, attempts: 6, fallbacks: 0, latencyMsAvg: 100 },
      { dayKey: dayKeyBefore(0), calls: 2, success: 1, attempts: 3, fallbacks: 1, latencyMsAvg: 300 },
    ]);

    // 세 지표 카드 + 스파크라인 SVG + 실제 경로(선)
    expect(html).toContain('data-testid="proxy-stats-trend"');
    expect(html).toContain('data-testid="proxy-stats-trend-spark-calls"');
    expect(html).toContain('data-testid="proxy-stats-trend-spark-successRate"');
    expect(html).toContain('data-testid="proxy-stats-trend-spark-latencyMsAvg"');
    // 아이콘 SVG 와 구분하려고 스파크라인의 viewBox·경로 속성으로 센다.
    expect(html.match(/viewBox="0 0 120 32"/g)?.length).toBe(3);
    expect(html.match(/vector-effect="non-scaling-stroke"/g)?.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain("전일 대비 -4회"); // 호출 6 → 2
    expect(html).toContain("전일 대비 -50%p"); // 성공률 100% → 50%
    expect(html).toContain("전일 대비 +200ms"); // 지연 100 → 300
    expect(html).toContain("기록 3일 / 7일");
  });

  it("기록이 없으면 빈 상태 문구를 보여 주고 SVG 는 그리지 않는다", () => {
    const html = render([], 7);
    expect(html).toContain('data-testid="proxy-stats-trend-empty"');
    expect(html).toContain("추이를 그릴 기록이 없습니다");
    expect(html).not.toContain('viewBox="0 0 120 32"');
    expect(html).not.toContain('fill="currentColor"');
  });

  it("1일 기록뿐이면 점 하나 + '비교할 이전 기록 없음' (거짓 증감 없음)", () => {
    const html = render([{ dayKey: dayKeyBefore(0), calls: 1, success: 1, attempts: 1, fallbacks: 0, latencyMsAvg: 47 }]);
    expect(html.match(/<circle cx=/g)?.length).toBe(2); // 성공률·지연은 모르는 날이 끊겨 점 하나
    expect(html.match(/vector-effect="non-scaling-stroke"/g)?.length).toBe(1); // 호출 수는 0 들 + 오늘 값의 선
    expect(html).toContain("비교할 이전 기록 없음");
    expect(html).not.toContain("전일 대비 +");
    expect(html).not.toContain("전일 대비 -");
    expect(html).not.toContain("전일 대비 변화");
  });

  it("공유 호출 추이는 지표를 지정한 만큼만 그린다(호출 수·성공률)", () => {
    const html = renderToStaticMarkup(
      createElement(ProxyStatsTrend, {
        days: 7,
        metrics: ["calls", "successRate"],
        rows: [{ dayKey: dayKeyBefore(0), calls: 1, success: 1, attempts: 1, fallbacks: 0, latencyMsAvg: 10 }],
        testId: "proxy-share-trend",
        title: "공유 호출 추이",
      }),
    );
    expect(html).toContain('data-testid="proxy-share-trend"');
    expect(html.match(/viewBox="0 0 120 32"/g)?.length).toBe(2);
    expect(html).toContain("공유 호출 추이");
  });
});

describe("ProxyStatsTrend — 접근성 요약 표(백로그 #32)", () => {
  it("접을 수 있는 details + table 에 지표별 최근값·이전 기록·전일 대비·최소/최대·기록일을 담는다", () => {
    const html = render([
      { dayKey: dayKeyBefore(2), calls: 4, success: 2, attempts: 6, fallbacks: 1, latencyMsAvg: 400 },
      { dayKey: dayKeyBefore(1), calls: 6, success: 6, attempts: 6, fallbacks: 0, latencyMsAvg: 100 },
      { dayKey: dayKeyBefore(0), calls: 2, success: 1, attempts: 3, fallbacks: 1, latencyMsAvg: 300 },
    ]);

    // 접힘 상태의 details(open 속성 없음) · 표 테스트 ID · 범례
    expect(html).toContain('<details class="mt-2 rounded-xl border border-line/70 bg-panel px-2.5 py-1.5" data-testid="proxy-stats-trend-summary"');
    expect(html).not.toContain('<details open');
    expect(html).toContain('data-testid="proxy-stats-trend-summary-table"');
    expect(html).toContain("표로 보기 — 지표별 최근값·이전 기록·전일 대비·기간 최소/최대");
    expect(html).toContain("기록 3일 / 7일");
    // 표 머리글은 scope=col, 지표 이름은 scope=row 로 스크린리더가 행·열을 연결한다.
    expect(html.match(/scope="col"/g)?.length).toBe(7);
    expect(html.match(/scope="row"/g)?.length).toBe(3);
    expect(html).toContain("<caption");
    expect(html).toContain("기록일 기준입니다");
    // 값 자체 — 최근값, 이전 기록값, 전일 대비, 최소·최대, 기록일 수
    expect(html).toContain('data-testid="proxy-stats-trend-summary-row-calls"');
    expect(html).toContain('data-testid="proxy-stats-trend-summary-latest-calls"');
    expect(html).toContain('data-testid="proxy-stats-trend-summary-row-successRate"');
    expect(html).toContain('data-testid="proxy-stats-trend-summary-row-latencyMsAvg"');
    // 호출 수 줄: 최근 2 · 이전 6 · 전일 대비 -4회 · 최소 2 · 최대 6 · 기록 3일
    expect(html).toMatch(/proxy-stats-trend-summary-latest-calls">2<span[^>]*> \(\d\d-\d\d\)<\/span><\/td>/);
    expect(html).toContain("전일 대비 -4회");
    expect(html).toContain("전일 대비 -50%p");
    expect(html).toContain("전일 대비 +200ms");
    expect(html).toContain("100ms");
    expect(html).toContain("400ms");
    expect(html).toContain("3일");
  });

  it("summaryMetrics 를 주면 그 지표까지 표에 넣는다(기본은 metrics 와 같음)", () => {
    const html = renderToStaticMarkup(
      createElement(ProxyStatsTrend, {
        days: 7,
        metrics: ["calls", "successRate"],
        rows: [{ dayKey: dayKeyBefore(0), calls: 4, success: 3, attempts: 5, fallbacks: 1, latencyMsAvg: 10 }],
        testId: "proxy-share-trend",
      }),
    );
    expect(html.match(/scope="row"/g)?.length).toBe(2);
    expect(html).toContain("proxy-share-trend-summary-table");
    expect(html).not.toContain('proxy-share-trend-summary-row-fallbackRate');

    const withFallback = renderToStaticMarkup(
      createElement(ProxyStatsTrend, {
        days: 7,
        metrics: ["calls", "successRate", "latencyMsAvg"],
        summaryMetrics: ["calls", "successRate", "latencyMsAvg", "fallbackRate"],
        rows: [{ dayKey: dayKeyBefore(0), calls: 4, success: 3, attempts: 5, fallbacks: 1, latencyMsAvg: 10 }],
      }),
    );
    expect(withFallback.match(/scope="row"/g)?.length).toBe(4);
    expect(withFallback).toContain('data-testid="proxy-stats-trend-summary-row-fallbackRate"');
    expect(withFallback).toContain("20%"); // 폴백률 1/5
  });

  it("테넌트 기준 제목이면 표의 캡션에도 그 제목이 그대로 들어간다", () => {
    const html = renderToStaticMarkup(
      createElement(ProxyStatsTrend, {
        days: 7,
        rows: [{ tenant: "t_aaaaaaaaaaaa", dayKey: dayKeyBefore(0), calls: 1, success: 1, attempts: 1, latencyMsAvg: 30 }],
        title: "최근 7일 추이 · t_aaaaaaaaaaaa",
      }),
    );
    expect(html).toContain("최근 7일 추이 · t_aaaaaaaaaaaa 요약");
  });
});
