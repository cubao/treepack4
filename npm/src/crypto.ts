import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, equalBytes } from "@noble/ciphers/utils.js";
import {
  FormatError,
  IntegrityError,
  PasscodeError,
  type KeyDerivation,
  join,
  utf8,
} from "./types.js";

export const digest = (bytes: Uint8Array) => sha256(bytes);
export const hex = bytesToHex;
export const checksum = (bytes: Uint8Array) => hex(digest(bytes));
export function verifyDigest(data: Uint8Array, hash: Uint8Array | string | undefined) {
  if (!hash) return;
  const match = typeof hash === "string" ? checksum(data) === hash : equalBytes(digest(data), hash);
  if (!match) throw new IntegrityError("Stored SHA-256 mismatch");
}
export const random = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export function rootAAD(head: Uint8Array, generation: number, previous: number, start: number) {
  const data = new Uint8Array(24);
  const view = new DataView(data.buffer);
  for (const [i, n] of [generation, previous, start].entries())
    view.setBigUint64(i * 8, BigInt(n), true);
  return join([utf8("treepack-v4-root"), head, data]);
}
export const PAGE = utf8("treepack-v4-page"),
  FILE = utf8("treepack-v4-file"),
  LEGACY_META = utf8("treepack-v3-meta"),
  LEGACY_BLOB = utf8("treepack-v3-blob");
export const DEFAULT_KDF_MEMORY = 262144;
export class Seal {
  private constructor(
    readonly info: Uint8Array,
    readonly kdf: KeyDerivation | null,
    private key?: Uint8Array,
  ) {}
  static async create(passcode?: string, kdf: KeyDerivation = "argon2id") {
    if (passcode === undefined) return new Seal(new Uint8Array(), null);
    if (typeof passcode !== "string" || !passcode)
      throw new PasscodeError("A nonempty passcode is required");
    if (kdf !== "argon2id" && kdf !== "pbkdf2") throw new TypeError("Invalid KDF");
    const enc = new Uint8Array(40);
    const params = new DataView(enc.buffer);
    enc[0] = 1;
    enc.set(random(16), 4);
    params.setUint32(36, 32, true);
    if (kdf === "argon2id") {
      params.setUint32(20, 3, true);
      params.setUint32(24, 65536, true);
    } else {
      enc[1] = 1;
      params.setUint32(28, 1000000, true);
    }
    return Seal.open(enc, passcode);
  }
  static async open(info: Uint8Array, passcode?: string, maxMemory = DEFAULT_KDF_MEMORY) {
    if (!info.length) return new Seal(info, null);
    if (info.length !== 40 || info[0] !== 1 || info[1] > 1 || info[2] || info[3])
      throw new FormatError("Unsupported encryption parameters");
    if (typeof passcode !== "string") throw new PasscodeError("This archive needs a passcode");
    const params = new DataView(info.buffer, info.byteOffset, 40);
    if (params.getUint32(32, true) !== 0 || params.getUint32(36, true) !== 32)
      throw new FormatError("Invalid encryption context");
    const salt = Uint8Array.from(info.subarray(4, 20));
    const password = utf8(passcode);
    try {
      if (info[1] === 0) {
        const iterations = params.getUint32(20, true) || 3;
        const memorySize = params.getUint32(24, true) || 32768;
        if (
          iterations > 16 ||
          memorySize < 8 ||
          !Number.isSafeInteger(maxMemory) ||
          memorySize > maxMemory
        )
          throw new FormatError("Argon2id exceeds configured limits");
        const { argon2id } = await import("hash-wasm");
        const key = await argon2id({
          password,
          salt,
          iterations,
          memorySize,
          parallelism: 1,
          hashLength: 32,
          outputType: "binary",
        });
        return new Seal(info, "argon2id", key);
      }
      const iterations = params.getUint32(28, true) || 1000000;
      if (iterations > 10000000) throw new FormatError("PBKDF2 exceeds configured limits");
      const api = globalThis.crypto?.subtle;
      if (api) {
        const base = await api.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
        const bits = await api.deriveBits(
          { name: "PBKDF2", hash: "SHA-256", salt, iterations },
          base,
          256,
        );
        return new Seal(info, "pbkdf2", new Uint8Array(bits));
      }
      const { pbkdf2, createSHA256 } = await import("hash-wasm");
      const key = await pbkdf2({
        password,
        salt,
        iterations,
        hashLength: 32,
        hashFunction: createSHA256(),
        outputType: "binary",
      });
      return new Seal(info, "pbkdf2", key);
    } finally {
      password.fill(0);
    }
  }
  seal(raw: Uint8Array, aad: Uint8Array) {
    if (!this.key) return raw;
    const nonce = random(12);
    return join([nonce, chacha20poly1305(this.key, nonce, aad).encrypt(raw)]);
  }
  unseal(raw: Uint8Array, aad: Uint8Array) {
    if (!this.key) return raw;
    if (raw.length < 28) throw new IntegrityError("Truncated encrypted block");
    try {
      return chacha20poly1305(this.key, raw.subarray(0, 12), aad).decrypt(raw.subarray(12));
    } catch {
      throw new PasscodeError("Wrong passcode or damaged encrypted block");
    }
  }
  dispose() {
    this.key?.fill(0);
  }
}
