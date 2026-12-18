/**
 * 통계 **추이**(스파크라인·전일 대비 증감) — 순수 계산 (백로그 #29 · v0.2.17).
 *
 * 왜 필요한가
 *  - v0.2.13~16 에서 `/console` 프록시 요약은 숫자 표와 기간 합계 비율까지만 보여 줬다.
 *    "요즘 호출이 늘었나, 성공률이 떨어졌나, 지연이 튀었나"는 날짜별 `rows[]` 를 눈으로 훑어야 알 수 있었다.
 *  - 이미 있는 `rows[]`(실행자 일별 통계 · 공유 호출 일별 통계)만으로 **순수 SVG 스파크라인**과
 *    **전일 대비 증감 배지**를 그린다. 외부 차트 라이브러리를 넣지 않으므로 비용은 0원이다.
 *
 * 안전·정확 원칙
 *  - 이 모듈은 **저장소·Node 전용 모듈을 import 하지 않는다** — 클라이언트 번들에서 그대로 쓰기 위해서다.
 *  - 데이터가 0~1일뿐이거나 분모가 0인 경우를 값으로 표현한다(`null`).
 *    · 기록이 없는 날짜(문서 없음)와 "기록은 있는데 호출 0" 을 구분한다(`recorded`).
 *    · 호출 수의 빈 날짜는 0으로 본다(그날 호출이 없었다는 뜻). 성공률·폴백률·지연은 `null`(모름).
 *  - 비교는 **마지막 두 기록일**만 쓴다. 중간 날짜가 비면 `gapDays` 로 몇 일을 건너뛰었는지 알린다
 *    (오늘 기록이 아직 없으면 어제와 그 전날을 비교 — "오늘 0" 으로 거짓 하락을 만들지 않는다).
 *  - 손상 값(문자·음수·NaN, 성공 수 > 호출 수)은 화면을 깨지 않게 0~100%/0 이상으로 자른다.
 */

export type TrendMetric = "calls" | "successRate" | "latencyMsAvg" | "fallbackRate";

/** 일별 통계 행에서 추이에 필요한 필드(저장소 타입과 구조적으로 호환). */
export interface TrendRowInput {
  dayKey: string;
  /** 관리자 전체 뷰의 행이면 어느 테넌트인지(테넌트별 추이 필터용 · 백로그 #33). */
  tenant?: string;
  calls?: number;
  success?: number;
  failed?: number;
  blocked?: number;
  attempts?: number;
  fallbacks?: number;
  latencyMsAvg?: number;
}

export interface TrendPoint {
  dayKey: string;
  /** 그 날짜에 통계 문서가 있었나. false = 기록 없는 날짜(0 으로 채운 칸). */
  recorded: boolean;
  calls: number;
  success: number;
  attempts: number;
  fallbacks: number;
  /** 성공률 % (0~100, 소수 1자리). 호출 0·기록 없음이면 null. */
  successRate: number | null;
  /** 폴백률 % — 분모는 호출이 아니라 **시도(attempts)**. 분모 0·기록 없음이면 null. */
  fallbackRate: number | null;
  /** 호출 1회 평균 지연(ms). 기록 없음·호출 0이면 null. */
  latencyMsAvg: number | null;
}

export const TREND_METRIC_LABELS: Record<TrendMetric, string> = {
  calls: "호출 수",
  successRate: "성공률",
  latencyMsAvg: "평균 지연",
  fallbackRate: "폴백률",
};

/** 성공률·폴백률 스파크라인의 y 축은 0~100% 로 고정한다(기간끼리 비교 가능). */
export const TREND_PERCENT_DOMAIN: readonly [number, number] = [0, 100];

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TREND_DAYS = 30;

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function count(value: unknown): number {
  return Math.max(0, Math.round(number(value)));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 0~100% 로 자른 비율. 분모가 0이면 null(0 나눗셈 방지). */
function percent(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((numerator / denominator) * 1000) / 10));
}

/** UTC 날짜 키 목록 — 오래된 날짜부터(오름차순), 마지막이 `now` 의 날짜. */
export function trendDayKeys(now: number, days: number): string[] {
  const safeDays = Math.max(1, Math.min(MAX_TREND_DAYS, Math.round(number(days)) || 7));
  const base = new Date(Number.isFinite(now) ? now : Date.now());
  const keys: string[] = [];
  for (let index = safeDays - 1; index >= 0; index -= 1) {
    const day = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - index));
    keys.push(day.toISOString().slice(0, 10));
  }
  return keys;
}

export interface TrendOptions {
  /** 창 크기(일, 1~30). 기본 7. */
  days?: number;
  /** 창의 기준 시각(UTC 날짜 기준). 기본 `Date.now()`. */
  now?: number;
  /** 기록 없는 날짜를 0 칸으로 채울지. 기본 true. false 면 행이 있는 날짜만. */
  fillGaps?: boolean;
}

interface MergedDay {
  calls: number;
  success: number;
  attempts: number;
  fallbacks: number;
  latencySum: number;
  latencyWeight: number;
}

/**
 * 일별 행들 → 오름차순 시계열. **순수 함수**.
 * 같은 날짜가 여러 개(관리자 전체 뷰 = 테넌트별 행)면 합산하고, 지연 평균은 호출 수로 가중 평균한다.
 * 창 밖의 행이 오면(서버·클라이언트 시계가 하루 어긋난 경우 등) 버리지 않고 창에 포함시켜
 * **데이터가 사라지지 않게** 최근 `days` 칸으로 자른다.
 */
export function buildTrendSeries(rows: TrendRowInput[] = [], options: TrendOptions = {}): TrendPoint[] {
  const days = Math.max(1, Math.min(MAX_TREND_DAYS, Math.round(number(options.days) || 7)));
  const now = Number.isFinite(options.now) ? (options.now as number) : Date.now();
  const fillGaps = options.fillGaps !== false;

  const merged = new Map<string, MergedDay>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const dayKey = typeof row?.dayKey === "string" && DAY_PATTERN.test(row.dayKey) ? row.dayKey : null;
    if (!dayKey) continue;
    const calls = count(row.calls);
    const latency = Math.max(0, number(row.latencyMsAvg));
    const weight = calls > 0 ? calls : 1;
    const found = merged.get(dayKey);
    if (found) {
      found.calls += calls;
      found.success += count(row.success);
      found.attempts += count(row.attempts);
      found.fallbacks += count(row.fallbacks);
      found.latencySum += latency * weight;
      found.latencyWeight += weight;
    } else {
      merged.set(dayKey, {
        calls,
        success: count(row.success),
        attempts: count(row.attempts),
        fallbacks: count(row.fallbacks),
        latencySum: latency * weight,
        latencyWeight: weight,
      });
    }
  }

  const rowKeys = [...merged.keys()].sort();
  let keys: string[];
  if (!fillGaps) {
    keys = rowKeys.slice(-days);
  } else {
    // 창(오늘까지 days 칸)과 실제 행 날짜의 합집합에서 최근 days 칸 — 시계가 어긋나도 행을 잃지 않는다.
    const union = new Set([...trendDayKeys(now, days), ...rowKeys]);
    keys = [...union].sort().slice(-days);
  }

  return keys.map((dayKey) => {
    const day = merged.get(dayKey);
    if (!day) {
      return {
        dayKey,
        recorded: false,
        calls: 0,
        success: 0,
        attempts: 0,
        fallbacks: 0,
        successRate: null,
        fallbackRate: null,
        latencyMsAvg: null,
      };
    }
    return {
      dayKey,
      recorded: true,
      calls: day.calls,
      success: day.success,
      attempts: day.attempts,
      fallbacks: day.fallbacks,
      successRate: percent(day.success, day.calls),
      fallbackRate: percent(day.fallbacks, day.attempts),
      latencyMsAvg: day.calls > 0 && day.latencyWeight > 0 ? Math.round(day.latencySum / day.latencyWeight) : null,
    };
  });
}

/**
 * 한 날짜의 지표 값.
 *  - 호출 수: 기록 없는 날짜는 0(그날 호출이 없었다는 뜻) — 선이 끊기지 않는다.
 *  - 비율·지연: 모르는 값은 null — 선을 끊어 "0" 으로 오해하지 않게 한다.
 */
export function trendMetricValue(point: TrendPoint, metric: TrendMetric): number | null {
  switch (metric) {
    case "calls":
      return point.recorded ? point.calls : 0;
    case "successRate":
      return point.recorded ? point.successRate : null;
    case "fallbackRate":
      return point.recorded ? point.fallbackRate : null;
    case "latencyMsAvg":
      return point.recorded ? point.latencyMsAvg : null;
    default:
      return null;
  }
}

/** 화면·배지에 쓰는 값 문구(정수·%) — 값이 없으면 `—`. */
export function formatTrendValue(metric: TrendMetric, value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (metric === "calls") return String(Math.round(value));
  if (metric === "latencyMsAvg") return `${Math.round(value)}ms`;
  return `${Math.round(value * 10) / 10}%`;
}

export interface SparklinePoint {
  x: number;
  y: number;
  value: number;
  index: number;
}

export interface SparklineSegment {
  /** `M x,y L x,y …` — 한 점짜리 구간은 `single: true`(점으로 그린다). */
  path: string;
  points: SparklinePoint[];
  single: boolean;
}

export interface Sparkline {
  width: number;
  height: number;
  min: number;
  max: number;
  /** 그린 점 수(빈 칸 제외). */
  count: number;
  segments: SparklineSegment[];
}

export interface SparklineOptions {
  width?: number;
  height?: number;
  padding?: number;
  /** y 축 하한·상한 고정(성공률은 0~100). 없으면 데이터 범위. */
  min?: number;
  max?: number;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/**
 * 값 배열 → SVG 스파크라인 좌표. **순수 함수**.
 *  - 빈 값(null)은 선을 끊는다(여러 구간). 유효한 값이 없으면 null.
 *  - 값이 하나뿐이면 가운데 점(single) 하나.
 *  - 모든 값이 같거나 min === max 면 세로 가운데 평평한 선(0 나눗셈 방지).
 */
export function buildSparkline(
  values: Array<number | null | undefined>,
  options: SparklineOptions = {},
): Sparkline | null {
  const width = clamp(number(options.width) || 120, 8, 4000);
  const height = clamp(number(options.height) || 36, 8, 4000);
  const padding = clamp(number(options.padding ?? 3), 0, Math.max(0, Math.min(width, height) / 2 - 1));

  const list = Array.isArray(values) ? values : [];
  const numeric = list.map((value) => (typeof value === "number" && Number.isFinite(value) ? value : null));
  const valid = numeric.filter((value): value is number => value !== null);
  if (valid.length === 0) return null;

  const fixedMin = typeof options.min === "number" && Number.isFinite(options.min) ? options.min : null;
  const fixedMax = typeof options.max === "number" && Number.isFinite(options.max) ? options.max : null;
  let min = fixedMin ?? Math.min(...valid);
  let max = fixedMax ?? Math.max(...valid);
  if (max < min) [min, max] = [max, min];

  const innerWidth = Math.max(0, width - padding * 2);
  const innerHeight = Math.max(0, height - padding * 2);
  const span = max - min;
  const stepX = numeric.length > 1 ? innerWidth / (numeric.length - 1) : 0;
  const xOf = (index: number) => round2(numeric.length > 1 ? padding + index * stepX : width / 2);
  const yOf = (value: number) =>
    round2(span === 0 ? height / 2 : padding + (1 - (value - min) / span) * innerHeight);

  const segments: SparklineSegment[] = [];
  let current: SparklinePoint[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const path = current.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x},${point.y}`).join(" ");
    segments.push({ path, points: current, single: current.length === 1 });
    current = [];
  };

  numeric.forEach((value, index) => {
    if (value === null) {
      flush();
      return;
    }
    current.push({ x: xOf(index), y: yOf(value), value, index });
  });
  flush();

  return { width, height, min, max, count: valid.length, segments };
}

export type TrendDirection = "up" | "down" | "flat" | "unknown";

export interface MetricDelta {
  metric: TrendMetric;
  current: number | null;
  previous: number | null;
  currentDayKey: string | null;
  previousDayKey: string | null;
  /** 절대 증감(호출 수는 회, 비율은 %p, 지연은 ms). 비교 불가면 null. */
  delta: number | null;
  /** 이전 값 대비 변화율(%). 이전 값이 0이면 null(0 나눗셈 방지). */
  changePct: number | null;
  direction: TrendDirection;
  /** 지표상 좋아졌나. 호출 수는 좋고 나쁨이 없어 null, 변화 없음도 null. */
  improved: boolean | null;
  /** 건너뛴 날짜 수(연속이면 0). */
  gapDays: number;
  /** 두 점이 연속된 날짜인가. */
  consecutive: boolean;
  /** 화면에 그대로 쓰는 짧은 문구. */
  label: string;
}

function dayIndex(dayKey: string | null): number | null {
  if (!dayKey || !DAY_PATTERN.test(dayKey)) return null;
  const ms = Date.parse(`${dayKey}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null;
}

function signed(metric: TrendMetric, value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  const magnitude = Math.abs(value);
  if (metric === "calls") return `${sign}${Math.round(magnitude)}회`;
  if (metric === "latencyMsAvg") return `${sign}${Math.round(magnitude)}ms`;
  return `${sign}${Math.round(magnitude * 10) / 10}%p`;
}

/**
 * 최근 기록일 vs 그 직전 기록일의 증감. **순수 함수**.
 * 기록이 2개 미만(0~1일)이면 `direction: "unknown"` + 안내 문구 — 화면은 배지를 숨기지 않고 그대로 보여 준다.
 */
export function compareTrendMetric(points: TrendPoint[], metric: TrendMetric = "calls"): MetricDelta {
  const recorded = (Array.isArray(points) ? points : [])
    .filter((point) => point && point.recorded)
    .map((point) => ({ dayKey: point.dayKey, value: trendMetricValue(point, metric) }))
    .filter((entry): entry is { dayKey: string; value: number } => typeof entry.value === "number" && Number.isFinite(entry.value));

  const current = recorded.length > 0 ? recorded[recorded.length - 1] : null;
  const previous = recorded.length > 1 ? recorded[recorded.length - 2] : null;

  if (!current) {
    return {
      metric,
      current: null,
      previous: null,
      currentDayKey: null,
      previousDayKey: null,
      delta: null,
      changePct: null,
      direction: "unknown",
      improved: null,
      gapDays: 0,
      consecutive: false,
      label: "기록 없음",
    };
  }

  if (!previous) {
    return {
      metric,
      current: current.value,
      previous: null,
      currentDayKey: current.dayKey,
      previousDayKey: null,
      delta: null,
      changePct: null,
      direction: "unknown",
      improved: null,
      gapDays: 0,
      consecutive: false,
      label: `${current.dayKey.slice(5)} 기록 · 비교할 이전 기록 없음`,
    };
  }

  const delta = round2(current.value - previous.value);
  const changePct = previous.value === 0 ? null : round2((delta / Math.abs(previous.value)) * 100);
  const direction: TrendDirection = delta > 0 ? "up" : delta < 0 ? "down" : "flat";
  const improved =
    direction === "flat" || metric === "calls" ? null : metric === "successRate" ? direction === "up" : direction === "down";

  const currentIndex = dayIndex(current.dayKey);
  const previousIndex = dayIndex(previous.dayKey);
  const gapDays =
    currentIndex !== null && previousIndex !== null ? Math.max(0, currentIndex - previousIndex - 1) : 0;
  const consecutive = gapDays === 0;
  const prefix = consecutive ? "전일 대비" : `${previous.dayKey.slice(5)} 대비`;

  return {
    metric,
    current: current.value,
    previous: previous.value,
    currentDayKey: current.dayKey,
    previousDayKey: previous.dayKey,
    delta,
    changePct,
    direction,
    improved,
    gapDays,
    consecutive,
    label: direction === "flat" ? `${prefix} 변화 없음` : `${prefix} ${signed(metric, delta)}`,
  };
}

/**
 * 지표 하나의 **요약 표 한 줄**(백로그 #32 · v0.2.18).
 * 스파크라인은 그림·aria-label 뿐이라 값 자체를 복사하거나 수치를 대조할 수 없다.
 * 이 구조가 최근값·이전 기록값·전일 대비·기간 내 최소/최대·기록일 수를 한 줄로 담아
 * 접을 수 있는 `<details>` 표의 원천이 된다.
 */
export interface TrendMetricSummary {
  metric: TrendMetric;
  /** 지표 이름(예: 호출 수). */
  label: string;
  /** 마지막 기록일의 값(모르는 값은 null). */
  latest: number | null;
  latestDayKey: string | null;
  latestText: string;
  /** 그 직전 기록일의 값(기록이 1일뿐이면 null). */
  previous: number | null;
  previousDayKey: string | null;
  previousText: string;
  delta: number | null;
  changePct: number | null;
  direction: TrendDirection;
  improved: boolean | null;
  /** 전일 대비 문구(compareTrendMetric.label 과 같다). */
  deltaLabel: string;
  /** 기간 안 **기록이 있는 날**의 최소·최대(모르는 값 null 은 제외). */
  min: number | null;
  minDayKey: string | null;
  minText: string;
  max: number | null;
  maxDayKey: string | null;
  maxText: string;
  /** 기록이 있는 날짜 수(값이 null 인 날도 기록일에는 포함). */
  recordedDays: number;
  /** 실제로 값을 계산할 수 있었던 날짜 수. */
  valueDays: number;
  /** 화면·스크린리더·복사용 한 줄 문구. */
  summary: string;
}

/**
 * 시계열 하나에서 지표 하나의 요약을 만든다. **순수 함수**.
 * 최소·최대는 기록 없는 빈 날짜(호출 수만 0으로 보는 칸)를 섞지 않고 **기록일 기준**으로 센다.
 */
export function summarizeTrendMetric(points: TrendPoint[], metric: TrendMetric): TrendMetricSummary {
  const list = Array.isArray(points) ? points : [];
  const delta = compareTrendMetric(list, metric);
  const label = TREND_METRIC_LABELS[metric];

  let recordedDays = 0;
  let valueDays = 0;
  let min: number | null = null;
  let minDayKey: string | null = null;
  let max: number | null = null;
  let maxDayKey: string | null = null;

  for (const point of list) {
    if (!point || !point.recorded) continue;
    recordedDays += 1;
    const value = trendMetricValue(point, metric);
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    valueDays += 1;
    if (min === null || value < min) {
      min = value;
      minDayKey = point.dayKey;
    }
    if (max === null || value > max) {
      max = value;
      maxDayKey = point.dayKey;
    }
  }

  const latestText = formatTrendValue(metric, delta.current);
  const previousText = delta.previous === null ? "—" : formatTrendValue(metric, delta.previous);
  const minText = formatTrendValue(metric, min);
  const maxText = formatTrendValue(metric, max);
  const day = (key: string | null) => (key ? ` (${key.slice(5)})` : "");
  const summary =
    recordedDays === 0
      ? `${label}: 기록 없음`
      : `${label}: 최근 ${latestText}${day(delta.currentDayKey)} · 이전 ${previousText}${day(delta.previousDayKey)} · ` +
        `${delta.label} · 기간 최소 ${minText}${day(minDayKey)} / 최대 ${maxText}${day(maxDayKey)} · 기록 ${recordedDays}일`;

  return {
    metric,
    label,
    latest: delta.current,
    latestDayKey: delta.currentDayKey,
    latestText,
    previous: delta.previous,
    previousDayKey: delta.previousDayKey,
    previousText,
    delta: delta.delta,
    changePct: delta.changePct,
    direction: delta.direction,
    improved: delta.improved,
    deltaLabel: delta.label,
    min,
    minDayKey,
    minText,
    max,
    maxDayKey,
    maxText,
    recordedDays,
    valueDays,
    summary,
  };
}

/**
 * 관리자 전체 뷰의 행들에서 한 테넌트의 행만 고른다(백로그 #33). **순수 함수**.
 * 이미 응답에 들어 있는 `rows[]`·`tenantRows[]` 만 거르므로 추가 API 호출·저장소 읽기가 없다.
 * `tenant` 가 비었으면 합산을 위해 전체 행을 그대로 돌려준다.
 */
export function filterTrendRowsByTenant(rows: TrendRowInput[], tenant?: string | null): TrendRowInput[] {
  const list = Array.isArray(rows) ? rows : [];
  if (!tenant) return list;
  return list.filter((row) => row && row.tenant === tenant);
}

/**
 * 테넌트 선택지 — 실행자 통계·공유 통계의 테넌트 목록을 중복 없이 합친다(정렬). **순수 함수**.
 */
export function collectTrendTenants(
  ...lists: Array<Array<{ tenant?: string | null } | null | undefined> | null | undefined>
): string[] {
  const found = new Set<string>();
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      if (item && typeof item.tenant === "string" && item.tenant) found.add(item.tenant);
    }
  }
  return [...found].sort();
}
