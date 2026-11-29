import { describe, expect, it } from "vitest";
import { decodeDocument, encodeDocument } from "@/src/lib/firestore-repo";

describe("Firestore REST encoding", () => {
  it("round-trips the nested slot record shape", () => {
    const record = {
      id: "slot_abc",
      providerId: "openai",
      label: "내 키",
      tier: "personal",
      enabled: true,
      monthlyQuota: 1200,
      usedQuota: 0,
      cooldownUntil: null,
      weight: 1,
      caps: { perMinute: 30, perDay: 1000 },
      usage: { minuteWindowStart: 1, minuteCalls: 0, dayKey: "2026-11-30", dayCalls: 0 },
      envelope: {
        v: 1,
        kekId: "kek",
        wrappedDek: { iv: "a", tag: "b", ciphertext: "c" },
        data: { iv: "d", tag: "e", ciphertext: "f" },
        fingerprint: "0123456789abcdef",
        createdAt: "2026-11-30T00:00:00.000Z",
      },
    };

    const decoded = decodeDocument({ name: "projects/p/databases/(default)/documents/slots/slot_abc", fields: encodeDocument(record) });
    expect(decoded).toEqual(record);
  });

  it("encodes numbers, booleans, nulls and arrays distinctly", () => {
    const fields = encodeDocument({ a: 1, b: 1.5, c: true, d: null, e: ["x", 2] });
    expect(fields.a).toEqual({ integerValue: "1" });
    expect(fields.b).toEqual({ doubleValue: 1.5 });
    expect(fields.c).toEqual({ booleanValue: true });
    expect(fields.d).toEqual({ nullValue: null });
    expect(fields.e).toHaveProperty("arrayValue");
  });
});
