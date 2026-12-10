/**
 * 카운터 자기 점검 — Firestore `increment` 변환(카운터) 경로가 실제로 더해지는지 확인한다.
 *
 * 2026-12-09 라이브 확인 중 찾은 회귀: Firestore REST `documents:commit` 은 `update` 와 함께
 * **`updateMask` 가 있을 때만** `updateTransforms` 를 적용한다. 마스크 없이 보내면 변환이 조용히
 * 무시돼 공유 일일 한도·마켓 호출 수·폐기 `version` 이 하나도 늘지 않았다(v0.2.9 에서 수정).
 * 그 수정이 다시 깨지지 않도록, 실제 저장소(운영이면 Firestore)에 **테스트 문서 1건**을 만들어
 * 증가·갱신·읽기·삭제를 한 번 수행하고 결과를 돌려준다.
 *
 * 안전 설계(Spark 무료 쓰기 한도 2만/일 보호)
 *  - 호출은 관리자 세션 + `?run=1` 로 **명시적으로 요청할 때만** 실행한다(매 요청 자동 실행 없음).
 *  - 프로세스당 **60초 간격**·**시간당 20회** 로 제한한다(폭주해도 쓰기가 쌓이지 않는다).
 *  - 쓰기는 실행 1회당 **3회**(증가 2 + 삭제 1). 테스트 문서는 성공·실패와 무관하게 삭제를 시도한다.
 *  - 문서 ID 는 매번 새로 만들고(`counter_<시각>_<난수>`), 값은 `kind`·`calls`·시각뿐이다(개인정보 없음).
 *
 * 판정은 클라이언트가 계산한 값이 아니라 **다시 읽은 값**으로 한다 — 변환이 무시되면 읽기에서 1로 남아 실패한다.
 */
import type { DocStore } from "./doc-store";

export const COUNTER_CHECK_COLLECTION = "healthChecks";
/** 같은 인스턴스에서 연속 실행을 막는 간격. */
export const COUNTER_CHECK_MIN_INTERVAL_MS = 60_000;
/** 시간(60분)당 최대 실행 횟수 — 최악의 경우에도 쓰기 60회/시간으로 묶인다. */
export const COUNTER_CHECK_HOURLY_CAP = 20;
/** 실행 1회가 쓰는 최대 문서 쓰기 수(문서 생성 + 증가/갱신 + 삭제). */
export const COUNTER_CHECK_WRITES = 3;

export interface CounterCheckStep {
  /** `create` | `increment_with_set` | `read_back` | `delete` | `read_after_delete` */
  name: string;
  ok: boolean;
  /** 사람이 읽을 짧은 결과(값·오류). 비밀값·uid 없음. */
  detail: string;
}

export interface CounterCheckResult {
  ok: boolean;
  ran: true;
  /** 어느 저장소에서 확인했는지. memory 면 실제 Firestore 경로의 회귀는 판정하지 못한다. */
  store: "memory" | "firestore";
  steps: CounterCheckStep[];
  /** 실제로 보낸 문서 쓰기 수(최대 3). */
  writes: number;
  durationMs: number;
  note: string;
}

export interface CounterCheckSkipped {
  ok: true;
  ran: false;
  reason: "cooldown" | "hourly_cap";
  /** 다음 실행까지 남은 시간(ms). */
  retryAfterMs: number;
  note: string;
}

export type CounterCheckOutcome = CounterCheckResult | CounterCheckSkipped;

export interface CounterCheckOptions {
  store: DocStore;
  now?: number;
  /** 테스트용: 문서 ID 고정. */
  docId?: string;
}

interface GateState {
  /** 최근 실행 시각(ms) — 1시간 창만 유지한다. */
  runs: number[];
}

const gates = new Map<DocStore, GateState>();

function gateFor(store: DocStore): GateState {
  let state = gates.get(store);
  if (!state) {
    state = { runs: [] };
    gates.set(store, state);
  }
  return state;
}

/** 테스트에서 게이트(간격·횟수 기록)를 비운다. */
export function resetCounterCheckGateForTests(): void {
  gates.clear();
}

function makeDocId(now: number): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `counter_${now.toString(36)}_${random}`;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 저장소에 테스트 문서를 만들어 카운터 경로를 실제로 실행하고, **다시 읽어** 확인한 뒤 지운다.
 * 어떤 단계가 실패해도 나머지 단계(특히 삭제)는 계속 시도하고, 전체 `ok` 는 모든 단계의 AND 다.
 */
export async function runCounterSelfCheck(options: CounterCheckOptions): Promise<CounterCheckResult> {
  const { store } = options;
  const started = options.now ?? Date.now();
  const docId = options.docId ?? makeDocId(started);
  const steps: CounterCheckStep[] = [];
  let writes = 0;

  const createdAt = new Date(started).toISOString();
  const updatedAt = new Date(started + 1).toISOString();

  // 1) 문서 만들기 + 1 증가(설정 필드와 함께 → updateMask 동반 경로)
  try {
    const created = await store.atomicIncrement(COUNTER_CHECK_COLLECTION, docId, () => ({
      commit: true,
      set: { kind: "counter_self_check", createdAt },
      increment: { calls: 1 },
    }));
    writes += 1;
    const calls = numberOrNull(created.data?.calls);
    steps.push({
      name: "create",
      ok: created.committed && calls === 1,
      detail: `committed=${created.committed} calls=${calls ?? "null"} attempts=${created.attempts}`,
    });
  } catch (error) {
    steps.push({ name: "create", ok: false, detail: `error: ${error instanceof Error ? error.message : "unknown"}` });
  }

  // 2) 같은 문서에 1 더 증가 + 다른 필드 갱신(updateMask + updateTransforms — v0.2.9 수정 지점)
  try {
    const incremented = await store.atomicIncrement(COUNTER_CHECK_COLLECTION, docId, (current) => {
      if (!current) return { commit: false };
      return { commit: true, set: { updatedAt }, increment: { calls: 1 } };
    });
    writes += 1;
    const calls = numberOrNull(incremented.data?.calls);
    steps.push({
      name: "increment_with_set",
      ok: incremented.committed && calls === 2,
      detail: `committed=${incremented.committed} calls=${calls ?? "null"} attempts=${incremented.attempts}`,
    });
  } catch (error) {
    steps.push({
      name: "increment_with_set",
      ok: false,
      detail: `error: ${error instanceof Error ? error.message : "unknown"}`,
    });
  }

  // 3) 저장소에서 다시 읽어 확인 — 변환이 조용히 무시되면 여기서 1(또는 null)로 남는다.
  try {
    const stored = await store.get(COUNTER_CHECK_COLLECTION, docId);
    const calls = numberOrNull(stored?.calls);
    const keep = stored?.kind === "counter_self_check" && stored?.createdAt === createdAt;
    const touched = stored?.updatedAt === updatedAt;
    steps.push({
      name: "read_back",
      ok: calls === 2 && keep && touched,
      detail: `calls=${calls ?? "null"} kind=${String(stored?.kind ?? "null")} createdAtKept=${keep} updatedAtSet=${touched}`,
    });
  } catch (error) {
    steps.push({ name: "read_back", ok: false, detail: `error: ${error instanceof Error ? error.message : "unknown"}` });
  }

  // 4) 테스트 문서 삭제(남기지 않는다)
  try {
    const deleted = await store.delete(COUNTER_CHECK_COLLECTION, docId);
    writes += 1;
    steps.push({ name: "delete", ok: deleted, detail: `deleted=${deleted}` });
  } catch (error) {
    steps.push({ name: "delete", ok: false, detail: `error: ${error instanceof Error ? error.message : "unknown"}` });
  }

  // 5) 삭제 확인
  try {
    const after = await store.get(COUNTER_CHECK_COLLECTION, docId);
    steps.push({ name: "read_after_delete", ok: after === null, detail: `exists=${after !== null}` });
  } catch (error) {
    steps.push({ name: "read_after_delete", ok: false, detail: `error: ${error instanceof Error ? error.message : "unknown"}` });
  }

  const ok = steps.every((step) => step.ok);
  return {
    ok,
    ran: true,
    store: store.kind,
    steps,
    writes,
    durationMs: Date.now() - started,
    note: ok
      ? store.kind === "firestore"
        ? "Firestore 카운터(updateMask + increment)가 실제로 더해지고, 테스트 문서는 삭제되었습니다."
        : "인메모리 저장소에서 카운터 경로가 정상입니다. Firestore 회귀는 배포(서비스 계정)에서 이 경로로 확인하세요."
      : "카운터 경로가 기대대로 동작하지 않았습니다. steps 의 실패 항목을 확인하세요(테스트 문서 삭제는 시도했습니다).",
  };
}

/**
 * 간격·횟수 제한을 통과할 때만 자기 점검을 실행한다.
 *
 * 실행 기록은 **기다리기 전에** 남긴다 — 동시에 들어온 요청 두 개가 둘 다 쓰지 않게 하기 위해서다.
 * 현재 시각(`now`)은 게이트 판정에만 쓰고, 점검 자체의 시각은 실행 시각을 그대로 쓴다.
 */
export async function maybeRunCounterSelfCheck(options: CounterCheckOptions): Promise<CounterCheckOutcome> {
  const { store } = options;
  const now = options.now ?? Date.now();
  const state = gateFor(store);
  const windowStart = now - 60 * 60 * 1000;
  state.runs = state.runs.filter((at) => at > windowStart);

  const last = state.runs[state.runs.length - 1];
  if (last !== undefined && now - last < COUNTER_CHECK_MIN_INTERVAL_MS) {
    return {
      ok: true,
      ran: false,
      reason: "cooldown",
      retryAfterMs: COUNTER_CHECK_MIN_INTERVAL_MS - (now - last),
      note: `자기 점검은 ${Math.round(COUNTER_CHECK_MIN_INTERVAL_MS / 1000)}초에 한 번만 실행합니다.`,
    };
  }

  if (state.runs.length >= COUNTER_CHECK_HOURLY_CAP) {
    const oldest = state.runs[0];
    return {
      ok: true,
      ran: false,
      reason: "hourly_cap",
      retryAfterMs: Math.max(0, oldest + 60 * 60 * 1000 - now),
      note: `자기 점검은 한 시간에 ${COUNTER_CHECK_HOURLY_CAP}회까지만 실행합니다(무료 쓰기 한도 보호).`,
    };
  }

  state.runs.push(now);
  return runCounterSelfCheck({ ...options, now });
}
