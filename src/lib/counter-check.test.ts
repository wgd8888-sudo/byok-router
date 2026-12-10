import { describe, expect, it } from "vitest";
import {
  COUNTER_CHECK_COLLECTION,
  COUNTER_CHECK_HOURLY_CAP,
  COUNTER_CHECK_MIN_INTERVAL_MS,
  maybeRunCounterSelfCheck,
  resetCounterCheckGateForTests,
  runCounterSelfCheck,
} from "./counter-check";
import { MemoryDocStore } from "./doc-store";

const NOW = Date.UTC(2026, 11, 10, 1, 30, 0);

describe("runCounterSelfCheck", () => {
  it("인메모리 저장소에서 다섯 단계를 모두 통과하고 테스트 문서를 남기지 않는다", async () => {
    const store = new MemoryDocStore();
    const result = await runCounterSelfCheck({ store, now: NOW, docId: "counter_fixed" });

    expect(result.ok).toBe(true);
    expect(result.ran).toBe(true);
    expect(result.store).toBe("memory");
    expect(result.writes).toBe(3);
    expect(result.steps.map((step) => step.name)).toEqual([
      "create",
      "increment_with_set",
      "read_back",
      "delete",
      "read_after_delete",
    ]);
    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(await store.get(COUNTER_CHECK_COLLECTION, "counter_fixed")).toBeNull();
    expect(await store.list(COUNTER_CHECK_COLLECTION)).toHaveLength(0);
  });

  it("변환이 조용히 무시되는 저장소(counter 회귀)를 읽기 단계에서 잡아낸다", async () => {
    // 2026-12-09 에 실제로 있었던 회귀: 증가분이 반영되지 않는 저장소.
    class LosingIncrementStore extends MemoryDocStore {
      override async atomicIncrement(
        collection: string,
        id: string,
        decide: Parameters<MemoryDocStore["atomicIncrement"]>[2],
        options?: Parameters<MemoryDocStore["atomicIncrement"]>[3],
      ) {
        return super.atomicIncrement(
          collection,
          id,
          (current) => {
            const decision = decide(current);
            // 증가만 빠진다(updateMask 없는 updateTransforms 처럼).
            return decision.commit ? { commit: true, set: decision.set } : decision;
          },
          options,
        );
      }
    }
    const store = new LosingIncrementStore();
    const result = await runCounterSelfCheck({ store, now: NOW, docId: "counter_regressed" });

    expect(result.ok).toBe(false);
    const readBack = result.steps.find((step) => step.name === "read_back");
    expect(readBack?.ok).toBe(false);
    expect(readBack?.detail).toContain("calls=null");
    expect(result.steps.find((step) => step.name === "create")?.ok).toBe(false);
    // 실패해도 테스트 문서 정리는 시도한다.
    expect(result.steps.find((step) => step.name === "read_after_delete")?.ok).toBe(true);
    expect(await store.get(COUNTER_CHECK_COLLECTION, "counter_regressed")).toBeNull();
  });

  it("삭제가 실패하면 ok:false 로 알리고 남은 문서를 숨기지 않는다", async () => {
    class StubbornStore extends MemoryDocStore {
      override async delete(): Promise<boolean> {
        return false;
      }
    }
    const store = new StubbornStore();
    const result = await runCounterSelfCheck({ store, now: NOW, docId: "counter_stuck" });

    expect(result.ok).toBe(false);
    expect(result.steps.find((step) => step.name === "delete")).toMatchObject({ ok: false, detail: "deleted=false" });
    expect(result.steps.find((step) => step.name === "read_after_delete")).toMatchObject({ ok: false });
    expect(result.note).toContain("실패");
  });

  it("저장소 오류를 던지지 않고 단계별 실패로 남긴다", async () => {
    class BrokenStore extends MemoryDocStore {
      override async atomicIncrement(): Promise<never> {
        throw new Error("Firestore 503: unavailable");
      }
    }
    const store = new BrokenStore();
    const result = await runCounterSelfCheck({ store, now: NOW, docId: "counter_broken" });

    expect(result.ok).toBe(false);
    expect(result.steps[0]).toMatchObject({ name: "create", ok: false });
    expect(result.steps[0].detail).toContain("Firestore 503");
    // attempt 카운트는 실제로 보낸 쓰기만 센다(실패한 호출은 서버에 닿았는지 알 수 없다).
    expect(result.writes).toBeLessThan(3);
  });
});

describe("maybeRunCounterSelfCheck 게이트", () => {
  it("같은 인스턴스에서 60초 안의 두 번째 실행은 건너뛴다", async () => {
    resetCounterCheckGateForTests();
    const store = new MemoryDocStore();

    const first = await maybeRunCounterSelfCheck({ store, now: NOW });
    expect(first.ran).toBe(true);
    expect(first.ok).toBe(true);

    const second = await maybeRunCounterSelfCheck({ store, now: NOW + 1_000 });
    expect(second).toMatchObject({ ok: true, ran: false, reason: "cooldown" });
    if (second.ran === false) expect(second.retryAfterMs).toBe(COUNTER_CHECK_MIN_INTERVAL_MS - 1_000);

    const third = await maybeRunCounterSelfCheck({ store, now: NOW + COUNTER_CHECK_MIN_INTERVAL_MS + 1 });
    expect(third.ran).toBe(true);
  });

  it("저장소마다 게이트가 따로다(다른 인스턴스는 자기 기록으로 판단)", async () => {
    resetCounterCheckGateForTests();
    const a = new MemoryDocStore();
    const b = new MemoryDocStore();
    expect((await maybeRunCounterSelfCheck({ store: a, now: NOW })).ran).toBe(true);
    expect((await maybeRunCounterSelfCheck({ store: b, now: NOW })).ran).toBe(true);
  });

  it("한 시간에 정해진 횟수를 넘기면 실행하지 않는다(무료 쓰기 보호)", async () => {
    resetCounterCheckGateForTests();
    const store = new MemoryDocStore();
    const step = COUNTER_CHECK_MIN_INTERVAL_MS + 1_000;
    let now = NOW;
    for (let index = 0; index < COUNTER_CHECK_HOURLY_CAP; index += 1) {
      const outcome = await maybeRunCounterSelfCheck({ store, now });
      expect(outcome.ran).toBe(true);
      now += step;
    }
    const capped = await maybeRunCounterSelfCheck({ store, now });
    expect(capped).toMatchObject({ ok: true, ran: false, reason: "hourly_cap" });
    if (capped.ran === false) expect(capped.retryAfterMs).toBeGreaterThan(0);
  });
});
