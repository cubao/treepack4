import { sha256 } from "@noble/hashes/sha2.js";
import { equalBytes } from "@noble/ciphers/utils.js";
import { check, decompress, frameSize, type NativeIndex } from "./native.js";
import { FILE, LEGACY_BLOB, hex } from "./crypto.js";
import { integer, IntegrityError } from "./types.js";
import { MiB } from "./source.js";
import type { Snapshot } from "./archive.js";

interface CopyTarget {
  index: NativeIndex;
  append: (bytes: Uint8Array) => void;
}
export function originalSize(raw: Uint8Array, compressed: boolean, limit: number) {
  if (!compressed) return raw.length;
  return frameSize(raw) ?? decompress(raw, limit).length;
}

/** One ordered scan shared by verification and lossless export. Never fetch
 * deleted bytes between live extents or merge across an old commit record. */
export async function scan(state: Snapshot, decode: boolean, copy?: CopyTarget) {
  const { fields, hashes } = await state.query("blocks");
  const missingHash = new Map<string, string>();
  const missingSize = new Map<string, number>();
  let copied = 0;
  const append = (data: Uint8Array) => {
    if (copy) {
      copy.append(data);
      copied += data.length;
    }
  };
  const read = (start: number, n: number) => state.source.read(state.base + start, n);
  // fields are start, end, original size (-1 for unknown), and flags.
  // Equal ranges refer to a single stored block on export.
  function next(i: number) {
    let j = i + 4;
    if (copy)
      while (j < fields.length && fields[j] === fields[i] && fields[j + 1] === fields[i + 1])
        j += 4;
    return j;
  }
  function validate(i: number, actual: Uint8Array) {
    if (fields[i + 3] & 2) {
      const offset = i * 8;
      if (!equalBytes(actual, hashes.subarray(offset, offset + 32)))
        throw new IntegrityError("Stored SHA-256 mismatch");
    } else if (copy) missingHash.set(fields[i] + ":" + fields[i + 1], hex(actual));
  }
  for (let i = 0; i < fields.length;) {
    const start = fields[i];
    let end = fields[i + 1],
      j = next(i);
    const needFrame =
      (decode && (fields[i + 3] & 1 || state.seal.kdf)) ||
      (copy && fields[i + 2] < 0 && fields[i + 3] & 1);
    if (end - start > MiB && !needFrame) {
      const hash = sha256.create();
      for (let offset = start; offset < end; offset += MiB) {
        const data = await read(offset, Math.min(MiB, end - offset));
        hash.update(data);
        append(data);
      }
      validate(i, hash.digest());
      i = j;
      continue;
    }
    if (needFrame) integer(end - start, "stored size", state.maxFile + 8 * MiB);
    while (j < fields.length && fields[j] === end && fields[j + 1] - start <= MiB) {
      end = fields[j + 1];
      j = next(j);
    }
    const window = await read(start, end - start);
    for (; i < j; i = next(i)) {
      const a = fields[i],
        b = fields[i + 1],
        size = fields[i + 2],
        flags = fields[i + 3];
      const stored = window.subarray(a - start, b - start);
      if (copy || flags & 2) validate(i, sha256(stored));
      if (copy && size < 0 && flags & 1)
        missingSize.set(a + ":" + b, originalSize(stored, true, state.maxFile));
      if (decode && (state.seal.kdf || flags & 1)) {
        if (size >= 0) integer(size, "file size", state.maxFile);
        const raw = state.seal.unseal(stored, state.footer ? FILE : LEGACY_BLOB);
        const data = flags & 1 ? decompress(raw, state.maxFile) : raw;
        if (data.length > state.maxFile || (state.footer && data.length !== size))
          throw new IntegrityError("Wrong decoded size");
      }
    }
    append(window);
  }
  if (copy) {
    const length = check(
      state.index.repack(
        copy.index,
        (a, b) => missingHash.get(a + ":" + b),
        (a, b) => missingSize.get(a + ":" + b),
      ),
    );
    if (length !== copied) throw new IntegrityError("Stored copy length mismatch");
  }
  return fields.length / 4;
}
