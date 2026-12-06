/**
 * 서버 런타임 조립: KEK·저장소·전송 계층을 한 곳에서 만든다.
 *
 * 모드
 *  - demo(기본): 외부 호출 없이 데모 업스트림 + 인메모리 저장소. 환경변수 0개로 동작.
 *  - live: BYOK_LIVE_PROXY=1 + BYOK_MASTER_KEY 설정 시 실제 provider 호출.
 */
import { auditActorLabel } from "./audit";
import { resolveMasterKey, type MasterKey } from "./crypto";
import { createDemoTransport } from "./demo-transport";
import { runProxy, type ProxyDeps } from "./proxy-service";
import { firestoreConfigured, getRepository, type SlotRepository } from "./repository";
import { fetchTransport } from "./transport";
import type { ProxyRequestInput, ProxyResult } from "./types";

export interface Runtime {
  kek: MasterKey;
  repository: SlotRepository;
  mode: "demo" | "live";
  demoReason: string | null;
}

export function isLiveMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BYOK_LIVE_PROXY === "1" && Boolean(env.BYOK_MASTER_KEY?.trim());
}

export async function getOwnerRepository(ownerId: string): Promise<SlotRepository> {
  const runtime = await getRuntime();
  return runtime.repository.forOwner(ownerId);
}

export async function getRuntime(): Promise<Runtime> {
  const kek = resolveMasterKey();
  const repository = await getRepository(kek);
  const live = isLiveMode();

  return {
    kek,
    repository,
    mode: live ? "live" : "demo",
    demoReason: live
      ? null
      : process.env.BYOK_LIVE_PROXY === "1"
        ? "BYOK_LIVE_PROXY=1 이지만 BYOK_MASTER_KEY 가 없어 데모로 동작합니다."
        : "BYOK_LIVE_PROXY 가 설정되지 않아 데모 업스트림을 사용합니다.",
  };
}

/** 프록시 실행 진입점. 데모 모드에서만 장애 주입을 허용한다. ownerId 로 테넌트를 좁힌다. */
export async function proxyWithRuntime(
  input: ProxyRequestInput,
  options: { ownerId?: string; allowedSlotIds?: string[]; actor?: string } = {},
): Promise<ProxyResult> {
  const runtime = await getRuntime();
  const demo = runtime.mode === "demo";

  // 감사 주체: 기본은 호출한 테넌트. 공유 호출처럼 저장소 테넌트와 실행 주체가 다를 때는 actor 로 따로 지정하고,
  // 슬롯 테넌트 라벨(ownerLabel)을 함께 남겨 "내 키로 일어난 일"도 그 테넌트 감사에서 볼 수 있게 한다.
  const ownerLabel = options.ownerId ? auditActorLabel(options.ownerId) : undefined;
  const actor = options.actor ?? ownerLabel;

  const deps: ProxyDeps = {
    repository: options.ownerId ? runtime.repository.forOwner(options.ownerId) : runtime.repository,
    kek: runtime.kek,
    demo,
    transport: demo
      ? createDemoTransport({ failures: input.simulate?.failures, rateLimitHeaders: true })
      : fetchTransport,
    random: Math.random,
    allowedSlotIds: options.allowedSlotIds,
    actor,
    ownerLabel,
  };

  return runProxy(input, deps);
}

export function storageLabel(repository: SlotRepository): "memory" | "firestore" {
  return repository.kind;
}

export function firestoreReady(): boolean {
  return firestoreConfigured();
}
