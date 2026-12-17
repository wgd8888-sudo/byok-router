import { describe, expect, it } from "vitest";
import {
  TREND_METRIC_LABELS,
  buildSparkline,
  buildTrendSeries,
  compareTrendMetric,
  formatTrendValue,
  trendDayKeys,
  trendMetricValue,
  type TrendRowInput,
} from "./proxy-stats-trend";

const NOW = Date.UTC(2026, 11, 17, 1, 32, 0); // 2026-12-17 01:32 UTC

function row(dayKey: string, partial: Omit<TrendRowInput, "dayKey"> = {}): TrendRowInput {
  return { dayKey, calls: 1, success: 1, attempts: 1, fallbacks: 0, latencyMsAvg: 100, ...partial };
}

describe("trendDayKeys — 추이 창의 날짜 키", () => {
  it("오름차순 7일, 마지막이 기준일(UTC)", () => {
    const keys = trendDayKeys(NOW, 7);
    expect(keys).toHaveLength(7);
    expect(keys[0]).toBe("2026-12-11");
    expect(keys[keys.length - 1]).toBe("2026-12-17");
    expect([...keys].sort()).toEqual(keys);
  });

  it("월·연 경계를 넘어도 날짜가 이어진다", () => {
    expect(trendDayKeys(Date.UTC(2026, 2, 2, 15, 0, 0), 5)).toEqual([
      "2026-02-26",
      "2026-02-27",
      "2026-02-28",
      "2026-03-01",
      "2026-03-02",
    ]);
  });

  it("일수는 1~30 으로 클램프(0·문자 → 7, 99 → 30)", () => {
    expect(trendDayKeys(NOW, 1)).toHaveLength(1);
    expect(trendDayKeys(NOW, 0)).toHaveLength(7);
    expect(trendDayKeys(NOW, Number.NaN)).toHaveLength(7);
    expect(trendDayKeys(NOW, 99)).toHaveLength(30);
  });
});

describe("buildTrendSeries — 일별 행 → 시계열", () => {
  it("기록 없는 날짜를 0 칸으로 채우고 오름차순으로 돌려준다", () => {
    const series = buildTrendSeries([row("2026-12-15", { calls: 2 }), row("2026-12-17", { calls: 5 })], {
      days: 3,
      now: NOW,
    });
    expect(series.map((point) => point.dayKey)).toEqual(["2026-12-15", "2026-12-16", "2026-12-17"]);
    expect(series.map((point) => point.recorded)).toEqual([true, false, true]);
    const gap = series[1];
    expect(gap.calls).toBe(0);
    expect(gap.successRate).toBeNull();
    expect(gap.fallbackRate).toBeNull();
    expect(gap.latencyMsAvg).toBeNull();
    // 호출 수는 기록 없는 날을 0 으로 본다(선이 끊기지 않는다).
    expect(trendMetricValue(gap, "calls")).toBe(0);
    expect(trendMetricValue(gap, "successRate")).toBeNull();
  });

  it("성공률·폴백률(분모=시도 수)·평균 지연을 계산한다", () => {
    const series = buildTrendSeries(
      [row("2026-12-17", { calls: 8, success: 6, attempts: 12, fallbacks: 3, latencyMsAvg: 250 })],
      { days: 1, now: NOW },
    );
    expect(series[0]).toMatchObject({
      recorded: true,
      calls: 8,
      successRate: 75,
      fallbackRate: 25,
      latencyMsAvg: 250,
    });
  });

  it("호출 0 인 기록은 비율·지연을 null 로 둔다(0 나눗셈 방지)", () => {
    const series = buildTrendSeries(
      [row("2026-12-17", { calls: 0, success: 0, attempts: 0, fallbacks: 0, latencyMsAvg: 0 })],
      { days: 1, now: NOW },
    );
    expect(series[0].recorded).toBe(true);
    expect(series[0].calls).toBe(0);
    expect(series[0].successRate).toBeNull();
    expect(series[0].fallbackRate).toBeNull();
    expect(series[0].latencyMsAvg).toBeNull();
  });

  it("같은 날짜의 여러 행(관리자 전체 뷰)은 합산하고 지연은 호출 수로 가중 평균한다", () => {
    const series = buildTrendSeries(
      [
        row("2026-12-17", { calls: 3, success: 3, attempts: 3, fallbacks: 0, latencyMsAvg: 100 }),
        row("2026-12-17", { calls: 1, success: 0, attempts: 2, fallbacks: 1, latencyMsAvg: 500 }),
      ],
      { days: 1, now: NOW },
    );
    expect(series[0]).toMatchObject({
      recorded: true,
      calls: 4,
      success: 3,
      attempts: 5,
      fallbacks: 1,
      successRate: 75,
      fallbackRate: 20,
      latencyMsAvg: 200,
    });
  });

  it("손상 값은 화면을 깨지 않게 자른다(문자·음수 → 0, 성공>호출 → 100%)", () => {
    const series = buildTrendSeries(
      [
        {
          dayKey: "2026-12-17",
          calls: 4,
          success: 9,
          attempts: Number.NaN,
          fallbacks: -3,
          latencyMsAvg: -50,
        } as unknown as TrendRowInput,
      ],
      { days: 1, now: NOW },
    );
    expect(series[0].calls).toBe(4);
    expect(series[0].successRate).toBe(100);
    expect(series[0].attempts).toBe(0);
    expect(series[0].fallbacks).toBe(0);
    expect(series[0].fallbackRate).toBeNull();
    expect(series[0].latencyMsAvg).toBe(0);
  });

  it("형식이 아닌 날짜 키는 버리고, 행이 없으면 창 전체가 '기록 없음' 이다", () => {
    const empty = buildTrendSeries([], { days: 2, now: NOW });
    expect(empty.map((point) => point.recorded)).toEqual([false, false]);
    const dirty = buildTrendSeries([{ dayKey: "2026/12/17", calls: 5 }, { dayKey: "", calls: 3 }], {
      days: 2,
      now: NOW,
    });
    expect(dirty.every((point) => !point.recorded)).toBe(true);
  });

  it("fillGaps=false 면 행이 있는 날짜만 남긴다", () => {
    const series = buildTrendSeries([row("2026-12-12"), row("2026-12-17")], {
      days: 7,
      now: NOW,
      fillGaps: false,
    });
    expect(series.map((point) => point.dayKey)).toEqual(["2026-12-12", "2026-12-17"]);
  });

  it("창 밖의 행(서버·클라이언트 날짜 어긋남)도 버리지 않고 최근 창에 넣는다", () => {
    const series = buildTrendSeries([row("2026-12-18", { calls: 2 })], { days: 3, now: NOW });
    expect(series.map((point) => point.dayKey)).toEqual(["2026-12-16", "2026-12-17", "2026-12-18"]);
    expect(series[2].recorded).toBe(true);
    expect(series[2].calls).toBe(2);
  });

  it("일수 상한 30 을 넘는 요청은 30 칸으로 자른다", () => {
    expect(buildTrendSeries([], { days: 99, now: NOW })).toHaveLength(30);
  });
});

describe("buildSparkline — 순수 SVG 좌표", () => {
  it("값이 없으면 null (빈 상태 문구용)", () => {
    expect(buildSparkline([])).toBeNull();
    expect(buildSparkline([null, undefined, Number.NaN])).toBeNull();
  });

  it("점이 하나면 가운데 한 점(single) — 세로 가운데 정렬", () => {
    const spark = buildSparkline([42], { width: 120, height: 36, padding: 3 });
    expect(spark).not.toBeNull();
    expect(spark?.count).toBe(1);
    expect(spark?.segments).toHaveLength(1);
    expect(spark?.segments[0].single).toBe(true);
    expect(spark?.segments[0].points[0]).toMatchObject({ x: 60, y: 18, value: 42, index: 0 });
  });

  it("모든 값이 같으면 0 나눗셈 없이 가운데 평평한 선", () => {
    const spark = buildSparkline([5, 5, 5], { width: 120, height: 36, padding: 3 });
    expect(spark?.min).toBe(5);
    expect(spark?.max).toBe(5);
    expect(spark?.segments[0].points.map((point) => point.y)).toEqual([18, 18, 18]);
    expect(spark?.segments[0].points.map((point) => point.x)).toEqual([3, 60, 117]);
  });

  it("빈 값은 선을 끊어 여러 구간으로 그린다", () => {
    const spark = buildSparkline([10, null, 20, 30], { width: 120, height: 36 });
    expect(spark?.segments).toHaveLength(2);
    expect(spark?.segments[0].single).toBe(true);
    expect(spark?.segments[1].single).toBe(false);
    expect(spark?.segments[1].points).toHaveLength(2);
    expect(spark?.count).toBe(3);
  });

  it("고정 도메인(0~100%)에서는 100 이 위, 0 이 아래, 50 이 가운데", () => {
    const spark = buildSparkline([100, 50, 0], { width: 120, height: 36, padding: 3, min: 0, max: 100 });
    expect(spark?.segments[0].points.map((point) => point.y)).toEqual([3, 18, 33]);
    expect(spark?.min).toBe(0);
    expect(spark?.max).toBe(100);
  });

  it("첫·마지막 점이 패딩 안쪽에 붙고 경로 문자열이 M/L 형식이다", () => {
    const spark = buildSparkline([1, 2], { width: 120, height: 36, padding: 3 });
    expect(spark?.segments[0].points[0].x).toBe(3);
    expect(spark?.segments[0].points[1].x).toBe(117);
    expect(spark?.segments[0].path).toMatch(/^M 3,33 L 117,3$/);
  });

  it("너무 작은 크기는 최소 크기로 클램프한다", () => {
    const spark = buildSparkline([1, 2], { width: 1, height: 1 });
    expect(spark?.width).toBe(8);
    expect(spark?.height).toBe(8);
  });
});

describe("compareTrendMetric — 최근 기록일 vs 직전 기록일", () => {
  function series(rows: TrendRowInput[], days = 7) {
    return buildTrendSeries(rows, { days, now: NOW });
  }

  it("기록이 없으면 unknown + '기록 없음'", () => {
    const delta = compareTrendMetric(series([]), "calls");
    expect(delta).toMatchObject({ direction: "unknown", current: null, previous: null, delta: null, label: "기록 없음" });
  });

  it("기록이 1일뿐이면 비교하지 않고 그 사실을 숨기지 않는다", () => {
    const delta = compareTrendMetric(series([row("2026-12-17", { calls: 3 })]), "calls");
    expect(delta.current).toBe(3);
    expect(delta.previous).toBeNull();
    expect(delta.direction).toBe("unknown");
    expect(delta.label).toBe("12-17 기록 · 비교할 이전 기록 없음");
  });

  it("0 에서 증가: 절대 증감은 계산하고 변화율은 null(0 나눗셈 방지)", () => {
    const delta = compareTrendMetric(
      series([row("2026-12-16", { calls: 0 }), row("2026-12-17", { calls: 5 })]),
      "calls",
    );
    expect(delta).toMatchObject({ delta: 5, changePct: null, direction: "up", label: "전일 대비 +5회" });
    expect(delta.improved).toBeNull(); // 호출 수는 좋고 나쁨이 없다
  });

  it("같으면 flat · 변화 없음", () => {
    const delta = compareTrendMetric(
      series([row("2026-12-16", { calls: 4 }), row("2026-12-17", { calls: 4 })]),
      "calls",
    );
    expect(delta).toMatchObject({ delta: 0, changePct: 0, direction: "flat", improved: null });
    expect(delta.label).toBe("전일 대비 변화 없음");
  });

  it("성공률 하락은 %p 로 표시하고 나빠짐으로 판정한다", () => {
    const delta = compareTrendMetric(
      series([
        row("2026-12-16", { calls: 8, success: 8 }),
        row("2026-12-17", { calls: 8, success: 7 }),
      ]),
      "successRate",
    );
    expect(delta.delta).toBe(-12.5);
    expect(delta.direction).toBe("down");
    expect(delta.improved).toBe(false);
    expect(delta.label).toBe("전일 대비 -12.5%p");
  });

  it("지연 감소는 좋아짐으로 판정한다", () => {
    const delta = compareTrendMetric(
      series([row("2026-12-16", { latencyMsAvg: 300 }), row("2026-12-17", { latencyMsAvg: 220 })]),
      "latencyMsAvg",
    );
    expect(delta).toMatchObject({ delta: -80, direction: "down", improved: true, label: "전일 대비 -80ms" });
  });

  it("중간 날짜가 비면 건너뛴 날짜 수를 알려 주고 기준일을 밝힌다", () => {
    const delta = compareTrendMetric(
      series([row("2026-12-14", { calls: 2 }), row("2026-12-16", { calls: 5 })], 7),
      "calls",
    );
    expect(delta.gapDays).toBe(1);
    expect(delta.consecutive).toBe(false);
    expect(delta.label).toBe("12-14 대비 +3회");
  });

  it("마지막 날 기록이 없으면 그 전 두 기록일을 비교한다(거짓 하락 방지)", () => {
    const delta = compareTrendMetric(
      series([row("2026-12-15", { calls: 1 }), row("2026-12-16", { calls: 3 })]),
      "calls",
    );
    expect(delta.currentDayKey).toBe("2026-12-16");
    expect(delta.previousDayKey).toBe("2026-12-15");
    expect(delta.label).toBe("전일 대비 +2회");
  });

  it("분모 0 으로 계산할 수 없는 비율(null)은 비교에서 건너뛴다", () => {
    const delta = compareTrendMetric(
      series([
        row("2026-12-14", { calls: 4, success: 4 }),
        row("2026-12-15", { calls: 0, success: 0, attempts: 0, fallbacks: 0 }),
        row("2026-12-16", { calls: 4, success: 2 }),
      ]),
      "successRate",
    );
    expect(delta.previousDayKey).toBe("2026-12-14");
    expect(delta.currentDayKey).toBe("2026-12-16");
    expect(delta.delta).toBe(-50);
    expect(delta.gapDays).toBe(1);
  });
});

describe("표시 도우미", () => {
  it("지표 이름·값 문구", () => {
    expect(TREND_METRIC_LABELS.calls).toBe("호출 수");
    expect(TREND_METRIC_LABELS.latencyMsAvg).toBe("평균 지연");
    expect(formatTrendValue("calls", 12.6)).toBe("13");
    expect(formatTrendValue("successRate", 66.66)).toBe("66.7%");
    expect(formatTrendValue("latencyMsAvg", 187.4)).toBe("187ms");
    expect(formatTrendValue("fallbackRate", null)).toBe("—");
  });
});
