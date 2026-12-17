"use client";

/**
 * 프록시 통계 **추이 카드** — 순수 SVG 스파크라인 + 전일 대비 증감 배지 (v0.2.17 · 백로그 #29).
 *
 * - 외부 차트 라이브러리 없이 `rows[]` 만으로 그린다(비용 0원, 클라이언트 번들 증가 없음).
 * - 값이 0~1일뿐이면 점 하나 + "비교할 이전 기록 없음" 으로 정직하게 표시하고,
 *   기록이 아예 없으면 빈 상태 문구로 안내한다.
 * - 되돌릴 수 없는 동작은 없다(읽기 전용 표시).
 */
import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import { useMemo } from "react";
import {
  TREND_METRIC_LABELS,
  buildSparkline,
  buildTrendSeries,
  compareTrendMetric,
  formatTrendValue,
  trendMetricValue,
  type TrendMetric,
  type TrendRowInput,
} from "@/src/lib/proxy-stats-trend";

const SPARK_WIDTH = 120;
const SPARK_HEIGHT = 32;

function isPercentMetric(metric: TrendMetric): boolean {
  return metric === "successRate" || metric === "fallbackRate";
}

interface TrendCardProps {
  metric: TrendMetric;
  series: ReturnType<typeof buildTrendSeries>;
  testId: string;
}

function TrendCard({ metric, series, testId }: TrendCardProps) {
  const values = series.map((point) => trendMetricValue(point, metric));
  const spark = buildSparkline(values, {
    width: SPARK_WIDTH,
    height: SPARK_HEIGHT,
    padding: 3,
    ...(isPercentMetric(metric) ? { min: 0, max: 100 } : {}),
  });
  const delta = compareTrendMetric(series, metric);
  const latest = delta.current;
  const recordedDays = series.filter((point) => point.recorded).length;
  const stroke = delta.improved === false ? "text-warn" : delta.improved === true ? "text-accent" : "text-muted";
  const badgeTone =
    delta.improved === true
      ? "border-accent/40 bg-accent/5 text-accent"
      : delta.improved === false
        ? "border-warn/40 bg-warn/5 text-warn"
        : "border-line bg-panel text-muted";
  const Icon = delta.direction === "up" ? TrendingUp : delta.direction === "down" ? TrendingDown : Minus;

  return (
    <div className="rounded-xl border border-line/70 px-2.5 py-2" data-testid={`${testId}-${metric}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[10px] text-muted">{TREND_METRIC_LABELS[metric]}</span>
        <span className="mono text-[12px] font-semibold" data-testid={`${testId}-value-${metric}`}>
          {formatTrendValue(metric, latest)}
        </span>
      </div>
      <svg
        aria-label={`${TREND_METRIC_LABELS[metric]} 스파크라인 — 최근 ${series.length}일 중 기록 ${recordedDays}일`}
        className={`mt-1 h-8 w-full ${stroke}`}
        data-testid={`${testId}-spark-${metric}`}
        preserveAspectRatio="none"
        role="img"
        viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      >
        {spark
          ? spark.segments.map((segment, index) =>
              segment.single ? (
                <circle cx={segment.points[0].x} cy={segment.points[0].y} key={`dot_${index}`} r={1.7} fill="currentColor" />
              ) : (
                <path
                  d={segment.path}
                  fill="none"
                  key={`line_${index}`}
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.8}
                  vectorEffect="non-scaling-stroke"
                />
              ),
            )
          : null}
      </svg>
      <p
        className={`mono mt-1 inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] ${badgeTone}`}
        data-testid={`${testId}-delta-${metric}`}
        title={
          delta.previous !== null && delta.changePct !== null
            ? `이전 ${formatTrendValue(metric, delta.previous)} → 지금 ${formatTrendValue(metric, delta.current)} (${delta.changePct > 0 ? "+" : ""}${delta.changePct}%)`
            : delta.label
        }
      >
        <Icon className="h-2.5 w-2.5" />
        {delta.label}
      </p>
    </div>
  );
}

interface ProxyStatsTrendProps {
  /** 일별 행(실행자 일별 통계 또는 공유 호출 일별 통계). */
  rows: TrendRowInput[];
  /** 조회 기간(일). */
  days: number;
  /** 그릴 지표(기본: 호출 수·성공률·평균 지연). */
  metrics?: TrendMetric[];
  /** data-testid 접두사 — 실행자 통계와 공유 통계를 구분한다. */
  testId?: string;
  title?: string;
}

export function ProxyStatsTrend({
  rows,
  days,
  metrics = ["calls", "successRate", "latencyMsAvg"],
  testId = "proxy-stats-trend",
  title,
}: ProxyStatsTrendProps) {
  // 창 기준 시각은 한 번만 잡는다(렌더마다 날짜 칸이 흔들리지 않게).
  const now = useMemo(() => Date.now(), []);
  const series = useMemo(() => buildTrendSeries(rows, { days, now }), [rows, days, now]);
  const recordedDays = series.filter((point) => point.recorded).length;
  const heading = title ?? `최근 ${series.length}일 추이`;
  const shown = metrics.slice(0, 4);

  if (recordedDays === 0) {
    return (
      <div className="mt-3 rounded-2xl border border-line border-dashed px-3 py-2" data-testid={testId}>
        <p className="text-[11px] font-medium">{heading}</p>
        <p className="mt-0.5 text-[10px] text-muted" data-testid={`${testId}-empty`}>
          추이를 그릴 기록이 없습니다. 이 기간에 호출이 기록되면 날짜별 선이 나타납니다(기록 없는 날짜는 호출 0).
        </p>
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-2xl border border-line bg-panel-2/40 px-3 py-2.5" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <p className="text-[11px] font-medium">{heading}</p>
        <p className="mono text-[10px] text-muted">
          기록 {recordedDays}일 / {series.length}일
          {recordedDays < series.length ? " · 빈 날짜는 선을 끊음(호출 수는 0)" : ""}
        </p>
      </div>
      <div className="mt-1.5 grid grid-cols-1 gap-1.5 sm:grid-cols-3">
        {shown.map((metric) => (
          <TrendCard key={metric} metric={metric} series={series} testId={testId} />
        ))}
      </div>
      <p className="mt-1.5 text-[10px] text-muted">
        전일 대비는 마지막 두 기록일을 비교합니다(오늘 기록이 없으면 어제·그 전날). 성공률·폴백률은 %p, 지연은 ms, 호출
        수는 회. 호출 수는 많고 적음이 좋고 나쁨이 아니어서 색으로 판정하지 않습니다.
      </p>
    </div>
  );
}
