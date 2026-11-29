import { evaluateSlot } from "@/src/lib/router-engine";
import { jsonOk } from "@/src/lib/http";
import { PROVIDER_LIST } from "@/src/lib/providers";
import { firestoreReady, getRuntime } from "@/src/lib/runtime";
import { MAX_BODY_BYTES, MAX_SLOTS } from "@/src/lib/validation";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const runtime = await getRuntime();
  const slots = await runtime.repository.list();
  const now = Date.now();
  const evaluations = slots.map((slot) => evaluateSlot(slot, now));

  return jsonOk({
    ok: true,
    service: "byok-router",
    version: "0.1.0",
    stage: "phase-1-mvp",
    mode: runtime.mode,
    demoReason: runtime.demoReason,
    timestamp: new Date(now).toISOString(),
    kek: {
      source: runtime.kek.source,
      idPrefix: runtime.kek.id.slice(0, 8),
      algorithm: "AES-256-GCM envelope (per-record DEK)",
      rotationReady: true,
    },
    storage: {
      kind: runtime.repository.kind,
      firestoreConfigured: firestoreReady(),
      note:
        runtime.repository.kind === "firestore"
          ? "Firestore REST 저장소 사용 중"
          : "인메모리 저장소(프로세스 재시작 시 초기화). Firestore 자격증명을 넣으면 자동 전환됩니다.",
    },
    slots: {
      total: evaluations.length,
      healthy: evaluations.filter((entry) => entry.health === "healthy").length,
      cooldown: evaluations.filter((entry) => entry.health === "cooldown").length,
      paused: evaluations.filter((entry) => entry.health === "paused").length,
      exhausted: evaluations.filter((entry) => entry.health === "exhausted").length,
    },
    providers: PROVIDER_LIST.map((provider) => ({
      id: provider.id,
      name: provider.name,
      host: provider.host,
      auth: provider.auth,
      paths: provider.allowedPathPrefixes.length,
    })),
    guards: {
      ssrfAllowlist: true,
      methodAllowlist: ["GET", "POST"],
      redirect: "blocked",
      maxBodyBytes: MAX_BODY_BYTES,
      maxSlots: MAX_SLOTS,
      cooldown: "exponential 1s→5m, key error 15m",
      caps: "per-minute / per-day",
    },
  });
}
