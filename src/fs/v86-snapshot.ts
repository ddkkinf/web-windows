/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Lightweight compressed live snapshot codec (`WWS1`) for v86 states.
 *
 * Keeps the clean initial title-screen snapshot (`quick.v86state`) untouched and stores
 * ongoing gameplay saves in `.state/save.v86state.gz` as:
 *   - Mode 1 (delta-HDB + gzip): strips the huge mostly-static FAT16 `hdb` (D:) drive
 *     (e.g. 292 MB in Costa del Sol 3), records only modified 4 KiB pages against
 *     `quick.v86state`'s base `hdb`, and gzip-compresses the CPU/RAM/device state + dirty pages.
 *     Shrinks 70–354 MB states down to ~14–23 MB in ~0.4–0.6s!
 *   - Mode 0 (full gzip): fallback when no matching base `hdb` is available.
 */

export interface SnapshotSlotMeta {
  slot: number; // 0 = auto, 1..4 = manual slots
  savedAt: number;
  bytes: number;
  thumbDataUrl?: string;
}

export type SnapshotSlotsManifest = Record<string, SnapshotSlotMeta>;

export function getSlotFileName(slot: number): string {
  const n = Math.max(0, Math.min(9, Math.floor(slot || 0)));
  return n === 0 ? "save.v86state.gz" : `slot-${n}.v86state.gz`;
}

const WWS1_MAGIC = [0x57, 0x57, 0x53, 0x31]; // "WWS1"
const PAGE_SIZE = 4096;

interface V86HdbSliceInfo {
  hdbStart: number;
  hdbLen: number;
}

/**
 * Locate the exact byte range of `ide.primary.slave` (`hdb`, D:) inside a raw v86 state buffer.
 */
export function locateV86StateHdbRange(stateBuf: ArrayBuffer): V86HdbSliceInfo | null {
  try {
    if (stateBuf.byteLength < 16) return null;
    const dv = new DataView(stateBuf);
    const infoLen = dv.getInt32(12, true);
    if (infoLen <= 0 || 16 + infoLen > stateBuf.byteLength) return null;

    const infoJson = new TextDecoder("utf-8").decode(new Uint8Array(stateBuf, 16, infoLen));
    const info = JSON.parse(infoJson) as {
      state?: any[];
      buffer_infos?: Array<{ length: number }>;
    };
    const hdbBufferId: unknown = info?.state?.[85]?.[0]?.[1]?.[28]?.[1]?.buffer_id;
    const bufferInfos = info?.buffer_infos;
    if (typeof hdbBufferId !== "number" || !Array.isArray(bufferInfos)) return null;

    let pos = 16 + infoLen;
    if (pos & 3) pos += 4 - (pos & 3);

    for (let i = 0; i < bufferInfos.length; i++) {
      const len = bufferInfos[i]?.length ?? 0;
      if (i === hdbBufferId) {
        if (pos + len > stateBuf.byteLength || len <= 512) return null;
        return { hdbStart: pos, hdbLen: len };
      }
      pos += len;
      if (pos & 3) pos += 4 - (pos & 3);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extract a copy of the base `hdb` (D:) Uint8Array from `quick.v86state`.
 */
export function extractBaseHdbFromV86State(stateBuf: ArrayBuffer): Uint8Array | null {
  const range = locateV86StateHdbRange(stateBuf);
  if (!range) return null;
  return new Uint8Array(stateBuf.slice(range.hdbStart, range.hdbStart + range.hdbLen));
}

async function gzipCompress(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === "undefined") {
    return raw;
  }
  const stream = new Blob([raw as unknown as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  const compressed = await new Response(stream).arrayBuffer();
  return new Uint8Array(compressed);
}

async function gzipDecompress(data: Uint8Array): Promise<Uint8Array> {
  // Check gzip magic header 0x1f 0x8b
  if (data.byteLength < 2 || data[0] !== 0x1f || data[1] !== 0x8b) {
    return data;
  }
  if (typeof DecompressionStream === "undefined") {
    throw new Error("이 브라우저는 압축 스냅샷 해제(DecompressionStream)를 지원하지 않습니다.");
  }
  const stream = new Blob([data as unknown as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const out = await new Response(stream).arrayBuffer();
  return new Uint8Array(out);
}

/**
 * Pack a raw `v86` state ArrayBuffer into a compact gzipped `WWS1` live snapshot.
 * If `baseHdb` matches the current state's `hdb` byte length, only modified 4 KiB pages are stored.
 */
export async function packLiveSnapshot(
  currentStateBuf: ArrayBuffer,
  baseHdb: Uint8Array | null,
): Promise<{ bytes: Uint8Array; mode: "delta" | "full"; dirtyPages: number }> {
  const range = baseHdb ? locateV86StateHdbRange(currentStateBuf) : null;

  if (range && baseHdb && range.hdbLen === baseHdb.byteLength) {
    const curBytes = new Uint8Array(currentStateBuf);
    const curHdb = curBytes.subarray(range.hdbStart, range.hdbStart + range.hdbLen);
    const totalPages = Math.ceil(range.hdbLen / PAGE_SIZE);
    const dirtyIndices: number[] = [];

    // Fast 32-bit word comparison per 4 KiB page (~25ms for 292 MB)
    const curU32 = new Uint32Array(
      currentStateBuf,
      range.hdbStart,
      Math.floor(range.hdbLen / 4),
    );
    const baseU32 = new Uint32Array(
      baseHdb.buffer,
      baseHdb.byteOffset,
      Math.floor(baseHdb.byteLength / 4),
    );
    const wordsPerPage = PAGE_SIZE / 4;

    for (let p = 0; p < totalPages; p++) {
      const wStart = p * wordsPerPage;
      const wEnd = Math.min(curU32.length, wStart + wordsPerPage);
      let dirty = false;
      for (let w = wStart; w < wEnd; w++) {
        if (curU32[w] !== baseU32[w]) {
          dirty = true;
          break;
        }
      }
      if (!dirty) {
        const tailStart = wEnd * 4;
        const tailEnd = Math.min(range.hdbLen, (p + 1) * PAGE_SIZE);
        for (let b = tailStart; b < tailEnd; b++) {
          if (curHdb[b] !== baseHdb[b]) {
            dirty = true;
            break;
          }
        }
      }
      if (dirty) dirtyIndices.push(p);
    }

    const prefixLen = range.hdbStart;
    const suffixStart = range.hdbStart + range.hdbLen;
    const suffixLen = curBytes.byteLength - suffixStart;

    let deltaBytesLen = 0;
    for (const p of dirtyIndices) {
      const pageLen = Math.min(PAGE_SIZE, range.hdbLen - p * PAGE_SIZE);
      deltaBytesLen += 4 + pageLen; // uint32 pageIdx + raw page bytes
    }

    // Header: 4 (magic) + 1 (mode) + 3 (pad) + 5*4 (hdbStart, hdbLen, prefixLen, suffixLen, dirtyCount) = 28 bytes
    const headerLen = 28;
    const rawPayload = new Uint8Array(headerLen + prefixLen + suffixLen + deltaBytesLen);
    const dv = new DataView(rawPayload.buffer);
    rawPayload.set(WWS1_MAGIC, 0);
    rawPayload[4] = 1; // mode = delta-hdb
    dv.setUint32(8, range.hdbStart, true);
    dv.setUint32(12, range.hdbLen, true);
    dv.setUint32(16, prefixLen, true);
    dv.setUint32(20, suffixLen, true);
    dv.setUint32(24, dirtyIndices.length, true);

    let cursor = headerLen;
    rawPayload.set(curBytes.subarray(0, prefixLen), cursor);
    cursor += prefixLen;
    if (suffixLen > 0) {
      rawPayload.set(curBytes.subarray(suffixStart), cursor);
      cursor += suffixLen;
    }
    for (const p of dirtyIndices) {
      const pageOff = p * PAGE_SIZE;
      const pageLen = Math.min(PAGE_SIZE, range.hdbLen - pageOff);
      dv.setUint32(cursor, p, true);
      cursor += 4;
      rawPayload.set(curHdb.subarray(pageOff, pageOff + pageLen), cursor);
      cursor += pageLen;
    }

    const compressed = await gzipCompress(rawPayload);
    return { bytes: compressed, mode: "delta", dirtyPages: dirtyIndices.length };
  }

  // Fallback: full gzip-compressed raw state with WWS1 mode=0 header
  const rawBytes = new Uint8Array(currentStateBuf);
  const rawPayload = new Uint8Array(8 + rawBytes.byteLength);
  rawPayload.set(WWS1_MAGIC, 0);
  rawPayload[4] = 0; // mode = full raw v86state
  rawPayload.set(rawBytes, 8);
  const compressed = await gzipCompress(rawPayload);
  return { bytes: compressed, mode: "full", dirtyPages: 0 };
}

/**
 * Unpack a `save.v86state.gz` (or legacy uncompressed `.v86state`) back into a full raw v86 state ArrayBuffer.
 * If it is a `WWS1` delta snapshot, `loadBaseHdb()` is invoked to obtain the immutable base `hdb`.
 */
export async function unpackLiveSnapshot(
  packedBuf: ArrayBuffer,
  loadBaseHdb: () => Promise<Uint8Array | null>,
): Promise<ArrayBuffer> {
  const decompressed = await gzipDecompress(new Uint8Array(packedBuf));

  const isWws1 =
    decompressed.byteLength >= 8 &&
    decompressed[0] === WWS1_MAGIC[0] &&
    decompressed[1] === WWS1_MAGIC[1] &&
    decompressed[2] === WWS1_MAGIC[2] &&
    decompressed[3] === WWS1_MAGIC[3];

  if (!isWws1) {
    // Plain legacy raw v86 state
    return decompressed.buffer.slice(
      decompressed.byteOffset,
      decompressed.byteOffset + decompressed.byteLength,
    ) as ArrayBuffer;
  }

  const mode = decompressed[4];
  if (mode === 0) {
    return decompressed.slice(8).buffer;
  }

  if (mode === 1) {
    if (decompressed.byteLength < 28) {
      throw new Error("손상된 압축 스냅샷(WWS1 헤더 부족)입니다.");
    }
    const dv = new DataView(decompressed.buffer, decompressed.byteOffset, decompressed.byteLength);
    const hdbStart = dv.getUint32(8, true);
    const hdbLen = dv.getUint32(12, true);
    const prefixLen = dv.getUint32(16, true);
    const suffixLen = dv.getUint32(20, true);
    const dirtyCount = dv.getUint32(24, true);

    const baseHdb = await loadBaseHdb();
    if (!baseHdb || baseHdb.byteLength !== hdbLen) {
      throw new Error("기본 스냅샷(quick.v86state)의 D: 디스크와 크기가 일치하지 않습니다.");
    }

    const totalOutLen = prefixLen + hdbLen + suffixLen;
    const out = new Uint8Array(totalOutLen);

    let cursor = 28;
    out.set(decompressed.subarray(cursor, cursor + prefixLen), 0);
    cursor += prefixLen;

    // Copy base HDB into exact hdbStart slot
    out.set(baseHdb, hdbStart);

    // Copy suffix
    if (suffixLen > 0) {
      out.set(decompressed.subarray(cursor, cursor + suffixLen), hdbStart + hdbLen);
      cursor += suffixLen;
    }

    // Patch dirty 4 KiB pages into HDB
    for (let i = 0; i < dirtyCount; i++) {
      const pageIdx = dv.getUint32(cursor, true);
      cursor += 4;
      const pageOff = pageIdx * PAGE_SIZE;
      const pageLen = Math.min(PAGE_SIZE, hdbLen - pageOff);
      out.set(decompressed.subarray(cursor, cursor + pageLen), hdbStart + pageOff);
      cursor += pageLen;
    }

    return out.buffer;
  }

  throw new Error(`지원하지 않는 스냅샷 형식입니다 (mode=${mode}).`);
}
