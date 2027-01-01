import { brotliDecompressSync } from "node:zlib";

/** The numbers that WOFF2 has for the names of the tables read here. */
const WOFF2_KNOWN_TAGS: Record<number, string> = {
  0: "cmap",
  1: "head",
  2: "hhea",
  3: "hmtx",
  4: "maxp",
  5: "name",
  6: "OS/2",
  7: "post",
  39: "avar",
  47: "fvar",
};

export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function readTag4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/** The tables of a WOFF2, TrueType or OpenType file by name, or null when it is none of these. */
export function readOpenTypeTables(bytes: Uint8Array): Map<string, { data: Uint8Array; transform: number }> | null {
  if (bytes.byteLength < 12) return null;
  const view = viewOf(bytes);
  const signature = view.getUint32(0);
  const tables = new Map<string, { data: Uint8Array; transform: number }>();

  if (signature === 0x774f4632) {
    let cursor = 48;
    const readBase128 = (): number => {
      let value = 0;
      for (let i = 0; i < 5; i++) {
        const byte = bytes[cursor++]!;
        value = (value << 7) | (byte & 0x7f);
        if ((byte & 0x80) === 0) return value;
      }
      throw new Error("Invalid WOFF2 UIntBase128");
    };
    const entries: { tag: string; transform: number; length: number }[] = [];
    const numTables = view.getUint16(12);
    for (let i = 0; i < numTables; i++) {
      const flags = bytes[cursor++]!;
      const tagIndex = flags & 63;
      const transform = (flags >> 6) & 3;
      let tag = "";
      if (tagIndex === 63) {
        tag = readTag4(bytes, cursor);
        cursor += 4;
      } else {
        tag = WOFF2_KNOWN_TAGS[tagIndex] ?? "";
      }
      const origLength = readBase128();
      const isTransformed = tagIndex === 10 || tagIndex === 11 ? transform !== 3 : transform !== 0;
      const length = isTransformed ? readBase128() : origLength;
      entries.push({ tag, transform, length });
    }
    const compressedSize = view.getUint32(20);
    const decompressed = new Uint8Array(brotliDecompressSync(bytes.subarray(cursor, cursor + compressedSize)));
    let offset = 0;
    for (const entry of entries) {
      if (entry.tag) {
        tables.set(entry.tag, {
          data: decompressed.subarray(offset, offset + entry.length),
          transform: entry.transform,
        });
      }
      offset += entry.length;
    }
    return tables;
  }

  const isSfnt = signature === 0x00010000 || signature === 0x4f54544f || signature === 0x74727565;
  if (!isSfnt) return null;

  const numTables = view.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const entryOff = 12 + i * 16;
    const tag = readTag4(bytes, entryOff);
    const dataOff = view.getUint32(entryOff + 8);
    const length = view.getUint32(entryOff + 12);
    tables.set(tag, { data: bytes.subarray(dataOff, dataOff + length), transform: 0 });
  }
  return tables;
}

/** One axis of a font with several weights in one file, and where a weight is on it, from -1 to 1. */
interface AxisPosition {
  axis: number;
  position: number;
}

const WEIGHT_AXIS = 0x77676874; // "wght"

const readFraction = (view: DataView, offset: number) => view.getInt16(offset) / 16384;

function isBetween(value: number, from: number, to: number): boolean {
  return value >= from && value <= to;
}

/** The weight closest to the target that a face is declared for, like "400", "bold" or "100 900". */
export function closestWeight(weightSpec: string, target: number): number {
  const declared = /bold/i.test(weightSpec) ? [700] : (weightSpec.match(/\d+/g)?.map(Number) ?? [400]);
  return Math.min(Math.max(target, declared[0]!), declared.at(-1)!);
}

/** Finds the weight in `fvar`, the list of axes. The weight that the file starts at is 0, the lightest -1, the boldest 1. */
function findWeight(fvar: DataView, weight: number): AxisPosition | undefined {
  const start = fvar.getUint16(4);
  const axisCount = fvar.getUint16(8);
  const axisSize = fvar.getUint16(10);
  for (let axis = 0; axis < axisCount; axis++) {
    const offset = start + axis * axisSize;
    if (fvar.getUint32(offset) !== WEIGHT_AXIS) continue;
    const min = fvar.getInt32(offset + 4) / 65536;
    const initial = fvar.getInt32(offset + 8) / 65536;
    const max = fvar.getInt32(offset + 12) / 65536;
    const wanted = Math.min(max, Math.max(min, weight));
    if (wanted === initial) return { axis, position: 0 };
    const range = wanted < initial ? initial - min : max - initial;
    return { axis, position: (wanted - initial) / range };
  }
}

/** Applies `avar`, in which a font says how its weights are spread over the axis: points, with a line between each two. */
function spreadPosition(avar: DataView, { axis, position }: AxisPosition): AxisPosition {
  let offset = 8;
  for (let i = 0; i < axis; i++) offset += 2 + avar.getUint16(offset) * 4;
  const pointCount = avar.getUint16(offset);
  for (let i = 1; i < pointCount; i++) {
    const point = offset + 2 + i * 4;
    const from = readFraction(avar, point - 4);
    const to = readFraction(avar, point);
    if (from === to || !isBetween(position, from, to)) continue;
    const newFrom = readFraction(avar, point - 2);
    const newTo = readFraction(avar, point + 2);
    return { axis, position: newFrom + ((position - from) / (to - from)) * (newTo - newFrom) };
  }
  return { axis, position };
}

/** How much a region of the weights counts at this position: fully at its peak, and less on the way to its ends. */
function regionShare(hvar: DataView, region: number, axisCount: number, at: AxisPosition): number {
  let share = 1;
  for (let axis = 0; axis < axisCount; axis++) {
    const offset = region + axis * 6;
    const from = readFraction(hvar, offset);
    const peak = readFraction(hvar, offset + 2);
    const to = readFraction(hvar, offset + 4);
    const position = axis === at.axis ? at.position : 0;
    if (peak === 0 || position === peak) continue;
    if (position <= from || position >= to) return 0;
    share *= position < peak ? (position - from) / (peak - from) : (to - position) / (to - peak);
  }
  return share;
}

/** `HVAR` keeps the changes in rows of several groups. This finds the group and row of a glyph. */
function findRow(hvar: DataView, glyph: number): { group: number; row: number } {
  const map = hvar.getUint32(8);
  if (!map) return { group: 0, row: glyph };
  const isLong = hvar.getUint8(map) === 1;
  const format = hvar.getUint8(map + 1);
  const count = isLong ? hvar.getUint32(map + 2) : hvar.getUint16(map + 2);
  const size = ((format >> 4) & 3) + 1;
  const offset = map + (isLong ? 6 : 4) + Math.min(glyph, count - 1) * size;
  let entry = 0;
  for (let i = 0; i < size; i++) entry = entry * 256 + hvar.getUint8(offset + i);
  const rowLimit = 2 ** ((format & 15) + 1);
  return { group: Math.floor(entry / rowLimit), row: entry % rowLimit };
}

function readSigned(view: DataView, offset: number, size: number): number {
  if (size === 4) return view.getInt32(offset);
  return size === 2 ? view.getInt16(offset) : view.getInt8(offset);
}

/** Adds up what each region changes about the width of a glyph. */
function readChange(hvar: DataView, group: number, row: number, shareOf: (region: number) => number): number {
  if (row >= hvar.getUint16(group)) return 0;
  const sizes = hvar.getUint16(group + 2);
  const regionCount = hvar.getUint16(group + 4);
  const hasLongNumbers = sizes >= 0x8000;
  const bigCount = sizes & 0x7fff;
  const smallSize = hasLongNumbers ? 2 : 1;
  const bigSize = smallSize * 2;
  const rowSize = bigCount * bigSize + (regionCount - bigCount) * smallSize;
  let offset = group + 6 + regionCount * 2 + row * rowSize;
  let change = 0;
  for (let i = 0; i < regionCount; i++) {
    const size = i < bigCount ? bigSize : smallSize;
    change += readSigned(hvar, offset, size) * shareOf(hvar.getUint16(group + 6 + i * 2));
    offset += size;
  }
  return change;
}

/**
 * For a font with several weights in one file: how much wider each glyph is at a weight than at the one the file starts
 * at, which is the only one that `hmtx` has. Undefined when the font has one weight or doesn't say. Reading past the end
 * of a table throws a RangeError.
 */
export function readWidthChanges(
  tables: ReadonlyMap<string, { data: Uint8Array }>,
  weight: number,
): ((glyph: number) => number) | undefined {
  const fvar = tables.get("fvar")?.data;
  const avar = tables.get("avar")?.data;
  const hvarBytes = tables.get("HVAR")?.data;
  if (!fvar || !hvarBytes) return undefined;
  let at = findWeight(viewOf(fvar), weight);
  if (!at) return undefined;
  if (avar) at = spreadPosition(viewOf(avar), at);

  const { axis, position } = at;
  const hvar = viewOf(hvarBytes);
  const store = hvar.getUint32(4);
  const regions = store + hvar.getUint32(store + 2);
  const axisCount = hvar.getUint16(regions);
  const shares = new Map<number, number>();
  const shareOf = (region: number): number => {
    const known = shares.get(region);
    if (known !== undefined) return known;
    const share = regionShare(hvar, regions + 4 + region * axisCount * 6, axisCount, { axis, position });
    shares.set(region, share);
    return share;
  };
  return (glyph) => {
    const { group, row } = findRow(hvar, glyph);
    return readChange(hvar, store + hvar.getUint32(store + 8 + group * 4), row, shareOf);
  };
}
