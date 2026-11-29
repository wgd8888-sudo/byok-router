import { describe, expect, it } from "vitest";
import {
  CryptoError,
  bodyHashOf,
  decodeMasterKey,
  decryptGcm,
  encryptGcm,
  fingerprintSecret,
  generateDek,
  maskSecret,
  openSecret,
  redactSecrets,
  resolveMasterKey,
  sealSecret,
} from "@/src/lib/crypto";

const kek = resolveMasterKey({} as unknown as NodeJS.ProcessEnv);
const SECRET = "sk-proj-abcdefghijklmnop1234567890wxyz";

describe("envelope encryption", () => {
  it("seals and opens a secret without losing a byte", () => {
    const envelope = sealSecret(SECRET, kek);
    expect(openSecret(envelope, kek)).toBe(SECRET);
  });

  it("never stores the plaintext or the DEK in the envelope", () => {
    const envelope = sealSecret(SECRET, kek);
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("abcdefghijklmnop");
    expect(envelope.data.ciphertext.length).toBeGreaterThan(0);
  });

  it("uses a fresh DEK and IV for every record", () => {
    const a = sealSecret(SECRET, kek);
    const b = sealSecret(SECRET, kek);
    expect(a.wrappedDek.ciphertext).not.toBe(b.wrappedDek.ciphertext);
    expect(a.data.iv).not.toBe(b.data.iv);
    expect(a.data.ciphertext).not.toBe(b.data.ciphertext);
    expect(a.fingerprint).toBe(b.fingerprint); // 같은 키 = 같은 지문
  });

  it("rejects a tampered ciphertext (GCM auth tag)", () => {
    const envelope = sealSecret(SECRET, kek);
    const bytes = Buffer.from(envelope.data.ciphertext, "base64");
    bytes[0] ^= 0xff;
    const tampered = {
      ...envelope,
      data: { ...envelope.data, ciphertext: bytes.toString("base64") },
    };
    expect(() => openSecret(tampered, kek)).toThrowError(CryptoError);
  });

  it("rejects a mismatched KEK instead of returning garbage", () => {
    const envelope = sealSecret(SECRET, kek);
    const otherKek = resolveMasterKey({
      BYOK_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    } as unknown as NodeJS.ProcessEnv);
    expect(otherKek.id).not.toBe(kek.id);
    expect(() => openSecret(envelope, otherKek)).toThrowError(/열 수 없습니다/);
  });

  it("rejects an unknown envelope version", () => {
    const envelope = sealSecret(SECRET, kek);
    const broken = { ...envelope, v: 2 as unknown as 1 };
    expect(() => openSecret(broken, kek)).toThrowError(/봉투 버전/);
  });

  it("round-trips raw GCM with a random DEK", () => {
    const dek = generateDek();
    const blob = encryptGcm("hello", dek);
    expect(decryptGcm(blob, dek).toString("utf8")).toBe("hello");
  });

  it("validates master key length", () => {
    expect(() => decodeMasterKey("too-short")).toThrowError(/32바이트/);
    expect(decodeMasterKey("00".repeat(32)).length).toBe(32);
  });

  it("derives a stable dev key when BYOK_MASTER_KEY is absent", () => {
    const a = resolveMasterKey({} as unknown as NodeJS.ProcessEnv);
    const b = resolveMasterKey({} as unknown as NodeJS.ProcessEnv);
    expect(a.source).toBe("dev");
    expect(a.id).toBe(b.id);
    expect(a.key.equals(b.key)).toBe(true);
  });
});

describe("masking and redaction", () => {
  it("masks sk- style keys keeping only prefix and last 4", () => {
    expect(maskSecret(SECRET)).toBe("sk-...wxyz");
    expect(maskSecret("sk-ant-api03-abcdef123456")).toBe("sk-...3456");
    expect(maskSecret("AIzaSyDemo_gemini_2f8c4a6e0b9d1c3f")).toBe("AIza...1c3f");
  });

  it("never echoes short secrets fully", () => {
    expect(maskSecret("abc")).toBe("ab••••");
    expect(maskSecret("")).toBe("••••");
  });

  it("redacts known secrets and key-shaped strings from logs", () => {
    const text = `failed key=${SECRET} also gsk_abcdefgh12345678 happened`;
    const redacted = redactSecrets(text, [SECRET]);
    expect(redacted).not.toContain(SECRET);
    expect(redacted).not.toContain("gsk_abcdefgh12345678");
    expect(redacted).toContain("[redacted]");
  });

  it("hashes bodies without keeping them", () => {
    const hash = bodyHashOf({ messages: [{ role: "user", content: SECRET }] });
    expect(hash).toHaveLength(16);
    expect(hash).not.toContain("sk-");
    expect(bodyHashOf({ a: 1 })).toBe(bodyHashOf({ a: 1 }));
    expect(bodyHashOf({ a: 1 })).not.toBe(bodyHashOf({ a: 2 }));
  });

  it("fingerprints deterministically and keyed", () => {
    const other = resolveMasterKey({ BYOK_MASTER_KEY: Buffer.alloc(32, 3).toString("base64") } as unknown as NodeJS.ProcessEnv);
    expect(fingerprintSecret(SECRET, kek)).toBe(fingerprintSecret(SECRET, kek));
    expect(fingerprintSecret(SECRET, kek)).not.toBe(fingerprintSecret(SECRET, other));
    expect(fingerprintSecret(SECRET, kek)).not.toContain("wxyz");
  });
});
