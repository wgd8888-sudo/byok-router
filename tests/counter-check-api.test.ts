import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as counterCheckGet } from "@/app/api/health/counters/route";
import { SESSION_COOKIE, issueSession } from "@/src/lib/auth";
import { COUNTER_CHECK_COLLECTION, resetCounterCheckGateForTests } from "@/src/lib/counter-check";
import { getDocStore, resetDocStoreForTests } from "@/src/lib/doc-store";
import { resetRepositoryForTests } from "@/src/lib/repository";

const ENV_KEYS = ["BYOK_ADMIN_PASSWORD", "BYOK_SESSION_SECRET", "BYOK_INSECURE_COOKIES"] as const;
const savedEnv: Record<string, string | undefined> = {};

const BASE = "http://localhost:3000";
const CHECK = `${BASE}/api/health/counters?run=1`;
const CHECK_NO_RUN = `${BASE}/api/health/counters`;

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.BYOK_ADMIN_PASSWORD = "test-admin-password";
  process.env.BYOK_SESSION_SECRET = "test-session-secret-counter-check";
  process.env.BYOK_INSECURE_COOKIES = "1";
  resetRepositoryForTests();
  resetDocStoreForTests();
  resetCounterCheckGateForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function adminCookie(): string {
  const session = issueSession();
  return `${SESSION_COOKIE}=${encodeURIComponent(session.token)}`;
}

function get(url: string, cookie?: string): Request {
  return new Request(url, { method: "GET", headers: cookie ? { cookie } : {} });
}

interface CheckJson {
  ok?: boolean;
  version?: string;
  ran?: boolean;
  reason?: string;
  store?: string;
  writes?: number;
  steps?: Array<{ name: string; ok: boolean; detail: string }>;
  maxWrites?: number;
  how?: string;
  error?: { code: string; message: string };
}

async function call(url: string, cookie?: string): Promise<{ response: Response; data: CheckJson }> {
  const response = await counterCheckGet(get(url, cookie));
  return { response, data: (await response.json()) as CheckJson };
}

describe("GET /api/health/counters", () => {
  it("비로그인(잠긴 배포)은 401 이고 아무것도 쓰지 않는다", async () => {
    const { response } = await call(CHECK);
    expect(response.status).toBe(401);
    expect(await getDocStore().list(COUNTER_CHECK_COLLECTION)).toHaveLength(0);
  });

  it("?run=1 이 없으면 안내만 하고 쓰지 않는다", async () => {
    const { response, data } = await call(CHECK_NO_RUN, adminCookie());
    expect(response.status).toBe(400);
    expect(data.error?.code).toBe("confirmation_required");
    expect(data.how).toBe("GET /api/health/counters?run=1");
    expect(data.maxWrites).toBe(3);
    expect(await getDocStore().list(COUNTER_CHECK_COLLECTION)).toHaveLength(0);
  });

  it("관리자 세션 + ?run=1 이면 다섯 단계를 실행하고 테스트 문서를 남기지 않는다", async () => {
    const { response, data } = await call(CHECK, adminCookie());
    expect(response.status).toBe(200);
    expect(data).toMatchObject({ ok: true, ran: true, version: "0.2.12", store: "memory", writes: 3 });
    expect(data.steps).toHaveLength(5);
    expect(data.steps?.every((step) => step.ok)).toBe(true);
    expect(await getDocStore().list(COUNTER_CHECK_COLLECTION)).toHaveLength(0);
  });

  it("곧바로 다시 부르면 간격 제한으로 건너뛴다(쓰기 없음)", async () => {
    await call(CHECK, adminCookie());
    const { response, data } = await call(CHECK, adminCookie());
    expect(response.status).toBe(200);
    expect(data).toMatchObject({ ok: true, ran: false, reason: "cooldown" });
    expect(await getDocStore().list(COUNTER_CHECK_COLLECTION)).toHaveLength(0);
  });

  it("관리자 비밀번호가 없는(열린 데모) 배포에서는 실행하지 않는다", async () => {
    delete process.env.BYOK_ADMIN_PASSWORD;
    const { response, data } = await call(CHECK);
    expect(response.status).toBe(403);
    expect(data.error?.code).toBe("check_disabled");
    expect(await getDocStore().list(COUNTER_CHECK_COLLECTION)).toHaveLength(0);
  });
});
