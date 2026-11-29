/**
 * 2단 봉투 암호화(Envelope Encryption).
 *
 *   KEK (BYOK_MASTER_KEY, 32B)  ──wrap──▶  DEK (레코드마다 새로 생성, 32B)
 *                                              │
 *                                       AES-256-GCM
 *                                              ▼
 *                                        API 키 원문
 *
 * - 레코드마다 DEK 를 새로 만들어 IV 재사용 문제를 원천 차단한다.
 * - KEK 를 교체하려면 wrappedDek 만 다시 감싸면 되고, 데이터 재암호화가 필요 없다.
 * - 복호화된 키는 요청 직전 메모리에서만 쓰고 로그·응답·에러에 남기지 않는다.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
} from "node:crypto";
import type { CipherBlob, SecretEnvelope } from "./types";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12; // GCM 권장 96bit
const DEK_BYTES = 32; // AES-256
const TAG_BYTES = 16; // GCM auth tag 기본 128bit

/** 로컬 데모 전용 KEK 시드. 운영에서는 반드시 BYOK_MASTER_KEY 를 넣는다. */
const DEV_SEED = "byok-router::local-demo-kek::v1";
const DEV_SALT = "byok-router-dev-salt::v1";

export type CryptoErrorCode =
  | "invalid_master_key"
  | "unsupported_version"
  | "kek_mismatch"
  | "decrypt_failed";

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, message: string) {
    super(message);
    this.name = "CryptoError";
    this.code = code;
  }
}

export interface MasterKey {
  key: Buffer;
  /** KEK 식별자(키 자체가 아닌 SHA-256 앞 12자). */
  id: string;
  source: "env" | "dev";
}

export function decodeMasterKey(raw: string): Buffer {
  const trimmed = raw.trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, "hex")
    : Buffer.from(trimmed, "base64");

  if (buf.length !== DEK_BYTES) {
    throw new CryptoError(
      "invalid_master_key",
      "BYOK_MASTER_KEY 는 32바이트여야 합니다(base64 또는 64자 hex).",
    );
  }
  return buf;
}

export function keyIdOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

let cachedDevKey: Buffer | null = null;

export function resolveMasterKey(env: NodeJS.ProcessEnv = process.env): MasterKey {
  const raw = env.BYOK_MASTER_KEY?.trim();
  if (raw) {
    const key = decodeMasterKey(raw);
    return { key, id: keyIdOf(key), source: "env" };
  }
  // 데모용: 코드에 박힌 시드에서 scrypt 로 유도한다. 로컬 확인용이며 운영 금지.
  // scrypt 는 의도적으로 느리므로 프로세스당 한 번만 계산한다.
  if (!cachedDevKey) {
    cachedDevKey = scryptSync(DEV_SEED, DEV_SALT, DEK_BYTES);
  }
  return { key: cachedDevKey, id: `dev-${keyIdOf(cachedDevKey).slice(0, 8)}`, source: "dev" };
}

export function generateDek(): Buffer {
  return randomBytes(DEK_BYTES);
}

export function encryptGcm(plaintext: Buffer | string, key: Buffer): CipherBlob {
  if (key.length !== DEK_BYTES) {
    throw new CryptoError("invalid_master_key", "AES-256 키 길이가 32바이트가 아닙니다.");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const input = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptGcm(blob: CipherBlob, key: Buffer): Buffer {
  const iv = Buffer.from(blob.iv, "base64");
  const tag = Buffer.from(blob.tag, "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new CryptoError("decrypt_failed", "암호문 형식이 올바르지 않습니다.");
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(Buffer.from(blob.ciphertext, "base64")),
      decipher.final(),
    ]);
  } catch {
    // GCM 인증 실패: 잘못된 키이거나 변조된 데이터. 세부 원인은 노출하지 않는다.
    throw new CryptoError("decrypt_failed", "복호화에 실패했습니다(키 불일치 또는 변조).");
  }
}

/** API 키 원문을 봉투 레코드로 봉인한다. */
export function sealSecret(secret: string, kek: MasterKey): SecretEnvelope {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    throw new CryptoError("invalid_master_key", "빈 키는 저장할 수 없습니다.");
  }
  const dek = generateDek();
  try {
    const wrappedDek = encryptGcm(dek, kek.key);
    const data = encryptGcm(secret, dek);
    return {
      v: 1,
      kekId: kek.id,
      wrappedDek,
      data,
      fingerprint: fingerprintSecret(secret, kek),
      createdAt: new Date().toISOString(),
    };
  } finally {
    dek.fill(0);
  }
}

/** 봉투 레코드를 열어 API 키 원문을 돌려준다. 호출 측은 사용 후 즉시 버린다. */
export function openSecret(envelope: SecretEnvelope, kek: MasterKey): string {
  if (envelope.v !== 1) {
    throw new CryptoError("unsupported_version", "지원하지 않는 봉투 버전입니다.");
  }
  if (envelope.kekId !== kek.id) {
    throw new CryptoError("kek_mismatch", "이 레코드는 현재 KEK 로 열 수 없습니다.");
  }
  const dek = decryptGcm(envelope.wrappedDek, kek.key);
  try {
    return decryptGcm(envelope.data, dek).toString("utf8");
  } finally {
    dek.fill(0);
  }
}

/** KEK 로 계산하는 키 지문. 같은 키의 중복 등록을 감지하되 원문은 드러나지 않는다. */
export function fingerprintSecret(secret: string, kek: MasterKey): string {
  return createHmac("sha256", kek.key).update(secret).digest("hex").slice(0, 16);
}

/**
 * UI·로그용 마스킹. `sk-proj-abcd...wxyz` → `sk-...wxyz`
 * 하이픈 접두사가 없으면 앞 4자만 남긴다(예: `AIza...9f2c`).
 */
export function maskSecret(secret: string): string {
  const value = secret.trim();
  if (value.length === 0) return "••••";
  if (value.length <= 8) return `${value.slice(0, 2)}••••`;

  const dashIndex = value.indexOf("-");
  const prefix =
    dashIndex > 0 && dashIndex <= 6
      ? value.slice(0, dashIndex + 1)
      : value.slice(0, Math.min(4, value.length));

  return `${prefix}...${value.slice(-4)}`;
}

const KEY_LIKE_PATTERN = /\b(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,})\b/g;

/** 임의 문자열에서 키처럼 보이는 조각과 알려진 키 원문을 지운다. */
export function redactSecrets(text: string, secrets: string[] = []): string {
  let output = text;
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join("[redacted]");
  }
  return output.replace(KEY_LIKE_PATTERN, "[redacted]");
}

/** 로그·감사용 본문 해시. 원문 본문은 저장하지 않는다. */
export function bodyHashOf(body: unknown): string {
  const serialized = typeof body === "string" ? body : JSON.stringify(body ?? {});
  return createHash("sha256").update(serialized).digest("hex").slice(0, 16);
}

export function bodyBytesOf(body: unknown): number {
  if (body === undefined || body === null) return 0;
  const serialized = typeof body === "string" ? body : JSON.stringify(body);
  return Buffer.byteLength(serialized, "utf8");
}
