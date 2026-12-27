import { el } from "./dom.js";
import { size } from "./paths.js";

const limit = 64 * 1024 * 1024;
export function arrayPreview(bytes: Uint8Array) {
  if (
    bytes.length < 10 ||
    bytes[0] !== 147 ||
    String.fromCharCode(...bytes.slice(1, 6)) !== "NUMPY"
  )
    throw new Error("Invalid NPY header");
  const major = bytes[6];
  if (major < 1 || major > 3) throw new Error("Unsupported NPY version");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const offset = major === 1 ? 10 : 12;
  const length = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  if (length > 65536 || offset + length > bytes.length) throw new Error("Invalid NPY header size");
  const header = new TextDecoder().decode(bytes.subarray(offset, offset + length));
  const dtype = /['"]descr['"]\s*:\s*['"]([<>=|])([ifub])([1248])['"]/.exec(header);
  const parsed = /['"]shape['"]\s*:\s*\(([\s\d,]*)\)/.exec(header);
  const order = /['"]fortran_order['"]\s*:\s*(True|False)/.exec(header);
  if (!dtype || !parsed || !order)
    throw new Error("Only plain numerical NumPy arrays can be displayed");
  const shape = parsed[1]
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map(Number);
  const little = dtype[1] !== ">",
    columnMajor = order[1] === "True";
  const stride = Number(dtype[3]),
    start = offset + length;
  const count = shape.reduce((n, d) => n * d, 1);
  if (
    shape.length > 64 ||
    shape.some((d) => !Number.isSafeInteger(d)) ||
    !Number.isSafeInteger(count) ||
    count * stride !== bytes.length - start
  )
    throw new Error("Size does not match array shape");
  const at = (i: number) => {
    const p = start + stride * i;
    switch (dtype[2] + dtype[3]) {
      case "f4":
        return view.getFloat32(p, little);
      case "f8":
        return view.getFloat64(p, little);
      case "u1":
        return view.getUint8(p);
      case "u2":
        return view.getUint16(p, little);
      case "u4":
        return view.getUint32(p, little);
      case "u8":
        return view.getBigUint64(p, little);
      case "i1":
        return view.getInt8(p);
      case "i2":
        return view.getInt16(p, little);
      case "i4":
        return view.getInt32(p, little);
      case "i8":
        return view.getBigInt64(p, little);
      case "b1":
        return Boolean(view.getUint8(p));
      default:
        throw new Error("Unsupported NumPy dtype");
    }
  };
  const values: string[][] = [];
  for (let i = 0; i < Math.min(count, 100); i++) {
    let n = i;
    const coords = shape.map(() => 0);
    for (let j = 0; j < shape.length; j++) {
      const idx = columnMajor ? j : shape.length - j - 1;
      coords[idx] = n % shape[idx];
      n = Math.floor(n / shape[idx]);
    }
    values.push(["[" + coords.join(", ") + "]", String(at(i))]);
  }
  return { shape, dtype: dtype.slice(1).join(""), count, values };
}
export async function arrays(bytes: Uint8Array, packed: boolean) {
  const result = el("div", "array-view");
  let parts: Record<string, Uint8Array> = { Array: bytes };
  if (packed) {
    const { unzipSync } = await import("fflate");
    let total = 0,
      items = 0;
    parts = unzipSync(bytes, {
      filter(info) {
        if (!info.name.endsWith(".npy")) return false;
        total += info.originalSize;
        if (++items > 100 || total > limit)
          throw new Error("NPZ preview is limited to 100 arrays and 64 MiB");
        return true;
      },
    });
  }
  const entries = Object.entries(parts);
  if (!entries.length) throw new Error("No NPY members found");
  for (const [name, part] of entries) {
    const { shape, dtype, count, values } = arrayPreview(part);
    const table = el("table");
    const head = table.createTHead().insertRow();
    for (const label of ["Index", "Value"]) head.append(el("th", "", label));
    const body = table.createTBody();
    for (const row of values) {
      const tr = body.insertRow();
      for (const value of row) tr.insertCell().textContent = value;
    }
    result.append(
      el("h3", "", name),
      el(
        "p",
        "muted",
        dtype +
          " · (" +
          shape.join(", ") +
          ") · " +
          size(part.length) +
          " · " +
          values.length +
          " / " +
          count +
          " values",
      ),
      table,
    );
  }
  return result;
}
