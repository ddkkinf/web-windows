/**
 * Pure TypeScript MBR + FAT16B + VFAT LFN (Long File Name) virtual hard disk
 * generator & extractor.
 *
 * Used to mount any local Windows game folder as a real writable IDE hard drive
 * (D: / hdb) inside Windows 95 / 98 / 3.1 / DOS running in v86, and extract
 * created/modified save files back to the user's local folder.
 */

export interface VirtualFileEntry {
  relPath: string;
  data: Uint8Array;
  mtimeMs?: number;
}

export interface BuildFat16Options {
  volumeLabel?: string;
  /** Extra free space in bytes added for save files & temp files (default 32 MB) */
  extraFreeBytes?: number;
}

const SECTOR_SIZE = 512;
const PARTITION_START_LBA = 63;
const HEADS = 16;
const SECTORS_PER_TRACK = 63;
const ROOT_ENTRY_COUNT = 512; // 32 sectors = 16 KB
const ROOT_DIR_SECTORS = (ROOT_ENTRY_COUNT * 32) / SECTOR_SIZE; // 32
const NUM_FATS = 2;
const RESERVED_SECTORS = 1;

const ATTR_DIRECTORY = 0x10;
const ATTR_ARCHIVE = 0x20;
const ATTR_VOLUME_ID = 0x08;
const ATTR_LFN = 0x0f;

interface TreeNode {
  name: string;
  isDir: boolean;
  data?: Uint8Array;
  mtimeMs: number;
  children: Map<string, TreeNode>;
  shortName11: Uint8Array;
  firstCluster: number;
  size: number;
}

function lfnChecksum(shortName11: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    sum = (((sum & 1) ? 0x80 : 0) + (sum >> 1) + shortName11[i]) & 0xff;
  }
  return sum;
}

function isValidShortChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code >= 0x41 && code <= 0x5a) return true; // A-Z
  if (code >= 0x30 && code <= 0x39) return true; // 0-9
  return "$%'-_@~`!(){}^#&".includes(ch);
}

function sanitizeShortPart(input: string): string {
  let out = "";
  const upper = input.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const ch = upper[i];
    if (isValidShortChar(ch)) {
      out += ch;
    } else if (ch !== " " && ch !== ".") {
      out += "_";
    }
  }
  return out;
}

function encodeShortName11(name: string, usedShortNames: Set<string>): { short11: Uint8Array; needsLfn: boolean } {
  const trimmed = name.trim();
  const lastDot = trimmed.lastIndexOf(".");
  let rawBase = lastDot > 0 ? trimmed.slice(0, lastDot) : trimmed;
  let rawExt = lastDot > 0 ? trimmed.slice(lastDot + 1) : "";

  const cleanBase = sanitizeShortPart(rawBase) || "FILE";
  const cleanExt = sanitizeShortPart(rawExt).slice(0, 3);

  const exact83 =
    trimmed === trimmed.toUpperCase() &&
    rawBase === cleanBase &&
    rawExt === cleanExt &&
    cleanBase.length >= 1 &&
    cleanBase.length <= 8 &&
    cleanExt.length <= 3 &&
    !trimmed.includes(" ") &&
    (lastDot <= 0 || trimmed.indexOf(".") === lastDot);

  let candidateBase = cleanBase.slice(0, 8);
  let candidateExt = cleanExt;
  let key = `${candidateBase.padEnd(8, " ")}${candidateExt.padEnd(3, " ")}`;
  let needsLfn = !exact83;

  if (usedShortNames.has(key) || !exact83) {
    if (usedShortNames.has(key) || cleanBase.length > 8 || rawBase !== cleanBase || rawExt !== cleanExt) {
      needsLfn = true;
      for (let num = 1; num < 999999; num++) {
        const suffix = `~${num}`;
        const prefixLen = Math.max(1, 8 - suffix.length);
        candidateBase = cleanBase.slice(0, prefixLen) + suffix;
        key = `${candidateBase.padEnd(8, " ")}${candidateExt.padEnd(3, " ")}`;
        if (!usedShortNames.has(key)) break;
      }
    }
  }

  usedShortNames.add(key);
  const short11 = new Uint8Array(11);
  for (let i = 0; i < 11; i++) {
    short11[i] = key.charCodeAt(i) & 0x7f;
  }
  return { short11, needsLfn };
}

function encodeDosDateTime(mtimeMs: number): { time: number; date: number } {
  const d = new Date(mtimeMs || Date.now());
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const date = ((year - 1980) << 9) | (month << 5) | day;
  const time = (hours << 11) | (minutes << 5) | seconds;
  return { time, date };
}

function makeLfnEntries(longName: string, shortName11: Uint8Array): Uint8Array[] {
  const checksum = lfnChecksum(shortName11);
  const codeUnits: number[] = [];
  for (let i = 0; i < longName.length; i++) {
    codeUnits.push(longName.charCodeAt(i));
  }

  const numEntries = Math.ceil(codeUnits.length / 13) || 1;
  const entries: Uint8Array[] = [];

  // LFN entries are stored in reverse order: last chunk first (with 0x40 flag) down to 1
  for (let seq = numEntries; seq >= 1; seq--) {
    const entry = new Uint8Array(32);
    const dv = new DataView(entry.buffer);
    entry[0] = seq | (seq === numEntries ? 0x40 : 0);
    entry[11] = ATTR_LFN;
    entry[12] = 0;
    entry[13] = checksum;
    dv.setUint16(26, 0, true);

    const startIdx = (seq - 1) * 13;
    const offsets = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
    for (let j = 0; j < 13; j++) {
      const charIdx = startIdx + j;
      let val: number;
      if (charIdx < codeUnits.length) {
        val = codeUnits[charIdx];
      } else if (charIdx === codeUnits.length) {
        val = 0x0000;
      } else {
        val = 0xffff;
      }
      dv.setUint16(offsets[j], val, true);
    }
    entries.push(entry);
  }

  return entries;
}

function makeShortEntry(
  shortName11: Uint8Array,
  attr: number,
  firstCluster: number,
  size: number,
  mtimeMs: number,
): Uint8Array {
  const entry = new Uint8Array(32);
  const dv = new DataView(entry.buffer);
  entry.set(shortName11, 0);
  entry[11] = attr;
  const { time, date } = encodeDosDateTime(mtimeMs);
  dv.setUint16(14, time, true); // Creation time
  dv.setUint16(16, date, true); // Creation date
  dv.setUint16(18, date, true); // Last access date
  dv.setUint16(20, 0, true);    // High cluster (0 for FAT16)
  dv.setUint16(22, time, true); // Write time
  dv.setUint16(24, date, true); // Write date
  dv.setUint16(26, firstCluster & 0xffff, true);
  dv.setUint32(28, size >>> 0, true);
  return entry;
}

function lbaToChs(lba: number): [number, number, number] {
  const maxLba = 1023 * HEADS * SECTORS_PER_TRACK;
  const clamped = Math.min(lba, maxLba);
  const cylinder = Math.floor(clamped / (HEADS * SECTORS_PER_TRACK));
  const rem = clamped % (HEADS * SECTORS_PER_TRACK);
  const head = Math.floor(rem / SECTORS_PER_TRACK);
  const sector = (rem % SECTORS_PER_TRACK) + 1;

  const cylHigh = (cylinder >> 8) & 0x03;
  const cylLow = cylinder & 0xff;
  return [head & 0xff, (sector & 0x3f) | (cylHigh << 6), cylLow];
}

function buildTree(files: VirtualFileEntry[]): TreeNode {
  const root: TreeNode = {
    name: "",
    isDir: true,
    mtimeMs: Date.now(),
    children: new Map(),
    shortName11: new Uint8Array(11),
    firstCluster: 0,
    size: 0,
  };

  for (const file of files) {
    const normalized = file.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const key = part.toLowerCase();

      if (isLast) {
        current.children.set(key, {
          name: part,
          isDir: false,
          data: file.data,
          mtimeMs: file.mtimeMs ?? Date.now(),
          children: new Map(),
          shortName11: new Uint8Array(11),
          firstCluster: 0,
          size: file.data.byteLength,
        });
      } else {
        let dir = current.children.get(key);
        if (!dir || !dir.isDir) {
          dir = {
            name: part,
            isDir: true,
            mtimeMs: file.mtimeMs ?? Date.now(),
            children: new Map(),
            shortName11: new Uint8Array(11),
            firstCluster: 0,
            size: 0,
          };
          current.children.set(key, dir);
        }
        current = dir;
      }
    }
  }

  return root;
}

function countDirectoryRawEntries(dir: TreeNode, isRoot: boolean): number {
  let count = isRoot ? 1 : 2; // volume label in root, or "." & ".." in subdir
  const used = new Set<string>();
  for (const child of dir.children.values()) {
    const { needsLfn } = encodeShortName11(child.name, used);
    if (needsLfn) {
      count += Math.ceil(child.name.length / 13) || 1;
    }
    count += 1;
  }
  return count;
}

function calculateNeededClusters(dir: TreeNode, clusterBytes: number, isRoot: boolean): number {
  let clusters = 0;
  for (const child of dir.children.values()) {
    if (child.isDir) {
      const entries = countDirectoryRawEntries(child, false);
      const dirBytes = Math.max(clusterBytes, entries * 32);
      clusters += Math.ceil(dirBytes / clusterBytes);
      clusters += calculateNeededClusters(child, clusterBytes, false);
    } else if (child.size > 0) {
      clusters += Math.ceil(child.size / clusterBytes);
    }
  }
  if (isRoot) {
    // Root directory uses fixed root sectors in FAT16
  }
  return clusters;
}

/**
 * Build a complete MBR + FAT16B + VFAT LFN disk image ArrayBuffer from virtual files.
 */
export function buildFat16DiskImage(
  files: VirtualFileEntry[],
  options: BuildFat16Options = {},
): ArrayBuffer {
  const volumeLabel = (options.volumeLabel || "WINGAME")
    .toUpperCase()
    .replace(/[^A-Z0-9 _-]/g, "")
    .slice(0, 11)
    .padEnd(11, " ");

  const root = buildTree(files);

  const totalRawBytes = files.reduce((acc, f) => acc + f.data.byteLength, 0);
  const extraFree =
    options.extraFreeBytes ??
    Math.max(32 * 1024 * 1024, Math.min(128 * 1024 * 1024, Math.ceil(totalRawBytes * 0.25)));

  // Pick sectorsPerCluster so total data clusters is comfortably in FAT16 range [4096..65000]
  let sectorsPerCluster = 8; // 4 KB
  let clusterBytes = sectorsPerCluster * SECTOR_SIZE;
  let totalDataClusters = 0;

  for (const spc of [4, 8, 16, 32, 64]) {
    sectorsPerCluster = spc;
    clusterBytes = spc * SECTOR_SIZE;
    const usedClusters = calculateNeededClusters(root, clusterBytes, true);
    const freeClusters = Math.ceil(extraFree / clusterBytes);
    const candidateClusters = Math.max(4120, usedClusters + freeClusters + 128);
    if (candidateClusters <= 65000) {
      totalDataClusters = candidateClusters;
      break;
    }
  }

  if (totalDataClusters === 0) {
    throw new Error(
      "게임 폴더 용량이 FAT16 최대 크기(~2GB)를 초과합니다. 대용량 CD 이미지는 .iso로 마운트해 주세요.",
    );
  }

  const fatEntries = totalDataClusters + 2;
  const sectorsPerFat = Math.ceil((fatEntries * 2) / SECTOR_SIZE);
  const dataSectors = totalDataClusters * sectorsPerCluster;
  const partitionSectors =
    RESERVED_SECTORS + NUM_FATS * sectorsPerFat + ROOT_DIR_SECTORS + dataSectors;

  // Align total disk sectors to cylinder boundary (HEADS * SECTORS_PER_TRACK = 1008)
  const cylSectors = HEADS * SECTORS_PER_TRACK;
  const totalDiskSectors =
    Math.ceil((PARTITION_START_LBA + partitionSectors) / cylSectors) * cylSectors;
  const totalDiskBytes = totalDiskSectors * SECTOR_SIZE;

  const diskBuffer = new ArrayBuffer(totalDiskBytes);
  const disk = new Uint8Array(diskBuffer);
  const dv = new DataView(diskBuffer);

  // 1. Write MBR (Sector 0)
  const partEntryOffset = 446;
  const startChs = lbaToChs(PARTITION_START_LBA);
  const endChs = lbaToChs(PARTITION_START_LBA + partitionSectors - 1);
  disk[partEntryOffset + 0] = 0x00; // Non-bootable data drive (D:)
  disk[partEntryOffset + 1] = startChs[0];
  disk[partEntryOffset + 2] = startChs[1];
  disk[partEntryOffset + 3] = startChs[2];
  disk[partEntryOffset + 4] = partitionSectors * SECTOR_SIZE < 32 * 1024 * 1024 ? 0x04 : 0x06; // FAT16
  disk[partEntryOffset + 5] = endChs[0];
  disk[partEntryOffset + 6] = endChs[1];
  disk[partEntryOffset + 7] = endChs[2];
  dv.setUint32(partEntryOffset + 8, PARTITION_START_LBA, true);
  dv.setUint32(partEntryOffset + 12, partitionSectors, true);
  disk[510] = 0x55;
  disk[511] = 0xaa;

  // 2. Write FAT16 Boot Sector (BPB) at PARTITION_START_LBA
  const bpbOff = PARTITION_START_LBA * SECTOR_SIZE;
  disk[bpbOff + 0] = 0xeb;
  disk[bpbOff + 1] = 0x3c;
  disk[bpbOff + 2] = 0x90;
  const oem = "MSDOS5.0";
  for (let i = 0; i < 8; i++) disk[bpbOff + 3 + i] = oem.charCodeAt(i);
  dv.setUint16(bpbOff + 11, SECTOR_SIZE, true);
  disk[bpbOff + 13] = sectorsPerCluster;
  dv.setUint16(bpbOff + 14, RESERVED_SECTORS, true);
  disk[bpbOff + 16] = NUM_FATS;
  dv.setUint16(bpbOff + 17, ROOT_ENTRY_COUNT, true);
  dv.setUint16(bpbOff + 19, partitionSectors < 65536 ? partitionSectors : 0, true);
  disk[bpbOff + 21] = 0xf8; // Fixed disk
  dv.setUint16(bpbOff + 22, sectorsPerFat, true);
  dv.setUint16(bpbOff + 24, SECTORS_PER_TRACK, true);
  dv.setUint16(bpbOff + 26, HEADS, true);
  dv.setUint32(bpbOff + 28, PARTITION_START_LBA, true);
  dv.setUint32(bpbOff + 32, partitionSectors >= 65536 ? partitionSectors : 0, true);

  // Extended BPB
  disk[bpbOff + 36] = 0x81; // Second hard drive
  disk[bpbOff + 37] = 0x00;
  disk[bpbOff + 38] = 0x29; // Extended boot signature
  dv.setUint32(bpbOff + 39, 0x20261202, true); // Volume serial
  for (let i = 0; i < 11; i++) disk[bpbOff + 43 + i] = volumeLabel.charCodeAt(i);
  const fsType = "FAT16   ";
  for (let i = 0; i < 8; i++) disk[bpbOff + 54 + i] = fsType.charCodeAt(i);
  disk[bpbOff + 510] = 0x55;
  disk[bpbOff + 511] = 0xaa;

  // Layout offsets (in bytes from start of disk)
  const fat1Offset = (PARTITION_START_LBA + RESERVED_SECTORS) * SECTOR_SIZE;
  const fat2Offset = fat1Offset + sectorsPerFat * SECTOR_SIZE;
  const rootDirOffset = fat2Offset + sectorsPerFat * SECTOR_SIZE;
  const dataAreaOffset = rootDirOffset + ROOT_DIR_SECTORS * SECTOR_SIZE;

  // FAT allocator
  const fat = new Uint16Array(fatEntries);
  fat[0] = 0xfff8;
  fat[1] = 0xffff;
  let nextFreeCluster = 2;

  function allocateChain(numClusters: number): number[] {
    const chain: number[] = [];
    for (let i = 0; i < numClusters; i++) {
      const c = nextFreeCluster++;
      if (c >= fatEntries) {
        throw new Error("FAT16 가상 디스크 공간이 부족합니다.");
      }
      chain.push(c);
    }
    for (let i = 0; i < chain.length; i++) {
      fat[chain[i]] = i + 1 < chain.length ? chain[i + 1] : 0xffff;
    }
    return chain;
  }

  function clusterOffset(cluster: number): number {
    return dataAreaOffset + (cluster - 2) * clusterBytes;
  }

  function writeDataToClusters(data: Uint8Array, chain: number[]): void {
    let offset = 0;
    for (const c of chain) {
      const dest = clusterOffset(c);
      const sliceLen = Math.min(clusterBytes, data.byteLength - offset);
      if (sliceLen > 0) {
        disk.set(data.subarray(offset, offset + sliceLen), dest);
        offset += sliceLen;
      }
    }
  }

  // Recursively write directory contents & allocate clusters
  function populateDirectory(dir: TreeNode, parentCluster: number, isRoot: boolean): void {
    const usedShortNames = new Set<string>();
    const rawEntries: Uint8Array[] = [];

    if (isRoot) {
      // Volume label entry
      const volName = new Uint8Array(11);
      for (let i = 0; i < 11; i++) volName[i] = volumeLabel.charCodeAt(i);
      rawEntries.push(makeShortEntry(volName, ATTR_VOLUME_ID, 0, 0, dir.mtimeMs));
    } else {
      // "." and ".." entries
      const dot = new Uint8Array(11).fill(0x20);
      dot[0] = 0x2e;
      const dotdot = new Uint8Array(11).fill(0x20);
      dotdot[0] = 0x2e;
      dotdot[1] = 0x2e;
      rawEntries.push(makeShortEntry(dot, ATTR_DIRECTORY, dir.firstCluster, 0, dir.mtimeMs));
      rawEntries.push(makeShortEntry(dotdot, ATTR_DIRECTORY, parentCluster, 0, dir.mtimeMs));
    }

    const sortedChildren = Array.from(dir.children.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    for (const child of sortedChildren) {
      const { short11, needsLfn } = encodeShortName11(child.name, usedShortNames);
      child.shortName11 = short11;

      if (child.isDir) {
        // Pre-calculate needed clusters for this subdirectory
        const childEntryCount = countDirectoryRawEntries(child, false);
        const dirClustersNeeded = Math.max(1, Math.ceil((childEntryCount * 32) / clusterBytes));
        const chain = allocateChain(dirClustersNeeded);
        child.firstCluster = chain[0];
        populateDirectory(child, isRoot ? 0 : dir.firstCluster, false);
      } else if (child.data && child.data.byteLength > 0) {
        const clustersNeeded = Math.ceil(child.data.byteLength / clusterBytes);
        const chain = allocateChain(clustersNeeded);
        child.firstCluster = chain[0];
        writeDataToClusters(child.data, chain);
      } else {
        child.firstCluster = 0;
      }

      if (needsLfn) {
        rawEntries.push(...makeLfnEntries(child.name, short11));
      }
      rawEntries.push(
        makeShortEntry(
          short11,
          child.isDir ? ATTR_DIRECTORY : ATTR_ARCHIVE,
          child.firstCluster,
          child.isDir ? 0 : child.size,
          child.mtimeMs,
        ),
      );
    }

    // Flatten rawEntries into bytes
    const totalDirBytes = rawEntries.length * 32;
    if (isRoot) {
      if (rawEntries.length > ROOT_ENTRY_COUNT) {
        throw new Error(
          `루트 디렉터리 항목 수가 너무 많습니다 (${rawEntries.length} > ${ROOT_ENTRY_COUNT}).`,
        );
      }
      for (let i = 0; i < rawEntries.length; i++) {
        disk.set(rawEntries[i], rootDirOffset + i * 32);
      }
    } else {
      const dirBuf = new Uint8Array(totalDirBytes);
      for (let i = 0; i < rawEntries.length; i++) {
        dirBuf.set(rawEntries[i], i * 32);
      }
      // Follow already-allocated chain for this subdirectory
      const chain: number[] = [];
      let cur = dir.firstCluster;
      while (cur >= 2 && cur < 0xfff8) {
        chain.push(cur);
        cur = fat[cur];
      }
      writeDataToClusters(dirBuf, chain);
    }
  }

  populateDirectory(root, 0, true);

  // 3. Write both FAT copies
  const fatBytes = new Uint8Array(sectorsPerFat * SECTOR_SIZE);
  const fatDv = new DataView(fatBytes.buffer);
  for (let i = 0; i < fat.length; i++) {
    fatDv.setUint16(i * 2, fat[i], true);
  }
  disk.set(fatBytes, fat1Offset);
  disk.set(fatBytes, fat2Offset);

  return diskBuffer;
}

function decodeShortName(entry: Uint8Array): string {
  let base = "";
  for (let i = 0; i < 8; i++) base += String.fromCharCode(entry[i]);
  let ext = "";
  for (let i = 8; i < 11; i++) ext += String.fromCharCode(entry[i]);
  base = base.trimEnd();
  ext = ext.trimEnd();
  return ext ? `${base}.${ext}` : base;
}

function decodeLfnChunk(entry: Uint8Array): string {
  const dv = new DataView(entry.buffer, entry.byteOffset, 32);
  const offsets = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
  let out = "";
  for (const off of offsets) {
    const code = dv.getUint16(off, true);
    if (code === 0x0000 || code === 0xffff) break;
    out += String.fromCharCode(code);
  }
  return out;
}

/**
 * Parse an MBR + FAT16 (or unpartitioned FAT16) ArrayBuffer and extract all
 * non-deleted files with full VFAT Long File Names.
 */
export function extractFat16DiskImage(buffer: ArrayBuffer): Map<string, Uint8Array> {
  const disk = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  const files = new Map<string, Uint8Array>();

  if (disk.byteLength < SECTOR_SIZE * 2) {
    return files;
  }

  // Detect MBR partition start or superfloppy BPB at sector 0
  let partStartLba = 0;
  const sig0 = dv.getUint16(510, true);
  if (sig0 === 0xaa55) {
    const pType = disk[446 + 4];
    const pStart = dv.getUint32(446 + 8, true);
    if ((pType === 0x04 || pType === 0x06 || pType === 0x0e || pType === 0x0b || pType === 0x0c) && pStart > 0) {
      partStartLba = pStart;
    }
  }

  const bpbOff = partStartLba * SECTOR_SIZE;
  if (bpbOff + SECTOR_SIZE > disk.byteLength) return files;

  const bytesPerSector = dv.getUint16(bpbOff + 11, true) || 512;
  const sectorsPerCluster = disk[bpbOff + 13];
  const reservedSectors = dv.getUint16(bpbOff + 14, true);
  const numFats = disk[bpbOff + 16];
  const rootEntryCount = dv.getUint16(bpbOff + 17, true);
  const sectorsPerFat16 = dv.getUint16(bpbOff + 22, true);

  if (!sectorsPerCluster || !sectorsPerFat16 || !rootEntryCount) {
    return files;
  }

  const rootDirSectors = Math.ceil((rootEntryCount * 32) / bytesPerSector);
  const fatOffset = bpbOff + reservedSectors * bytesPerSector;
  const rootDirOffset = fatOffset + numFats * sectorsPerFat16 * bytesPerSector;
  const dataAreaOffset = rootDirOffset + rootDirSectors * bytesPerSector;
  const clusterBytes = sectorsPerCluster * bytesPerSector;

  function readFatEntry(cluster: number): number {
    const off = fatOffset + cluster * 2;
    if (off + 2 > disk.byteLength) return 0xffff;
    return dv.getUint16(off, true);
  }

  function readClusterChain(startCluster: number, maxBytes?: number): Uint8Array {
    if (startCluster < 2) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    const visited = new Set<number>();
    let cur = startCluster;
    let total = 0;

    while (cur >= 2 && cur < 0xfff8 && !visited.has(cur)) {
      visited.add(cur);
      const off = dataAreaOffset + (cur - 2) * clusterBytes;
      if (off < 0 || off + clusterBytes > disk.byteLength) break;
      chunks.push(disk.subarray(off, off + clusterBytes));
      total += clusterBytes;
      if (maxBytes !== undefined && total >= maxBytes) break;
      cur = readFatEntry(cur);
    }

    const finalLen = maxBytes !== undefined ? Math.min(total, maxBytes) : total;
    const out = new Uint8Array(finalLen);
    let pos = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.byteLength, finalLen - pos);
      if (take <= 0) break;
      out.set(chunk.subarray(0, take), pos);
      pos += take;
    }
    return out;
  }

  function walkDirectory(dirBytes: Uint8Array, prefix: string, depth: number): void {
    if (depth > 32) return;

    let lfnChunks: Array<{ seq: number; text: string }> = [];
    let lfnExpectedChecksum = -1;

    for (let off = 0; off + 32 <= dirBytes.byteLength; off += 32) {
      const entry = dirBytes.subarray(off, off + 32);
      const firstByte = entry[0];

      if (firstByte === 0x00) break; // End of directory
      if (firstByte === 0xe5) {
        // Deleted entry
        lfnChunks = [];
        lfnExpectedChecksum = -1;
        continue;
      }

      const attr = entry[11];
      if (attr === ATTR_LFN) {
        const seq = firstByte & 0x1f;
        const isFirst = (firstByte & 0x40) !== 0;
        if (isFirst) {
          lfnChunks = [];
          lfnExpectedChecksum = entry[13];
        }
        if (entry[13] === lfnExpectedChecksum) {
          lfnChunks.push({ seq, text: decodeLfnChunk(entry) });
        } else {
          lfnChunks = [];
          lfnExpectedChecksum = -1;
        }
        continue;
      }

      if ((attr & ATTR_VOLUME_ID) !== 0) {
        lfnChunks = [];
        lfnExpectedChecksum = -1;
        continue;
      }

      const short11 = entry.subarray(0, 11);
      const shortName = decodeShortName(entry);

      let fileName = shortName;
      if (lfnChunks.length > 0 && lfnChecksum(short11) === lfnExpectedChecksum) {
        lfnChunks.sort((a, b) => a.seq - b.seq);
        const assembled = lfnChunks.map((c) => c.text).join("").trim();
        if (assembled) {
          fileName = assembled;
        }
      }
      lfnChunks = [];
      lfnExpectedChecksum = -1;

      if (fileName === "." || fileName === "..") continue;

      const entryDv = new DataView(entry.buffer, entry.byteOffset, 32);
      const firstCluster = entryDv.getUint16(26, true);
      const fileSize = entryDv.getUint32(28, true);
      const relPath = prefix ? `${prefix}/${fileName}` : fileName;

      if ((attr & ATTR_DIRECTORY) !== 0) {
        const subDirBytes = readClusterChain(firstCluster);
        walkDirectory(subDirBytes, relPath, depth + 1);
      } else {
        const content = fileSize > 0 ? readClusterChain(firstCluster, fileSize) : new Uint8Array(0);
        files.set(relPath, content);
      }
    }
  }

  const rootBytes = disk.subarray(rootDirOffset, rootDirOffset + rootDirSectors * bytesPerSector);
  walkDirectory(rootBytes, "", 0);

  return files;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface ChangedFileItem {
  relPath: string;
  data: Uint8Array;
  status: "created" | "modified";
  /** Fast FNV-1a 32-bit digest of `data` */
  hash?: number;
  writeTime?: number;
  writeDate?: number;
  firstCluster?: number;
}

export interface Fat16FileSignature {
  origPath: string;
  size: number;
  hash: number;
  writeTime?: number;
  writeDate?: number;
  firstCluster?: number;
}

const FAST_HASH_ALWAYS_MAX_BYTES = 2 * 1024 * 1024; // Always hash files <= 2MB (covers all save files even within 2s FAT timestamp granularity)

function fnv1aUpdate(hash: number, data: Uint8Array): number {
  let h = hash >>> 0;
  for (let i = 0; i < data.byteLength; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function computeBytesHash(data: Uint8Array): number {
  return fnv1aUpdate(0x811c9dc5, data);
}

function isIgnoredSystemRelPath(upperRelPath: string): boolean {
  return (
    upperRelPath === "AUTORUN.BAT" ||
    upperRelPath === ".__EXIT__" ||
    upperRelPath.startsWith("RECYCLED/") ||
    upperRelPath.startsWith("SYSTEM VOLUME INFORMATION/")
  );
}

interface ParsedFat16Layout {
  disk: Uint8Array;
  dv: DataView;
  bytesPerSector: number;
  sectorsPerCluster: number;
  fatOffset: number;
  rootDirOffset: number;
  rootDirSectors: number;
  dataAreaOffset: number;
  clusterBytes: number;
}

function parseFat16Layout(buffer: ArrayBuffer): ParsedFat16Layout | null {
  const disk = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  if (disk.byteLength < SECTOR_SIZE * 2) return null;

  let partStartLba = 0;
  const sig0 = dv.getUint16(510, true);
  if (sig0 === 0xaa55) {
    const pType = disk[446 + 4];
    const pStart = dv.getUint32(446 + 8, true);
    if (
      (pType === 0x04 || pType === 0x06 || pType === 0x0e || pType === 0x0b || pType === 0x0c) &&
      pStart > 0
    ) {
      partStartLba = pStart;
    }
  }

  const bpbOff = partStartLba * SECTOR_SIZE;
  if (bpbOff + SECTOR_SIZE > disk.byteLength) return null;

  const bytesPerSector = dv.getUint16(bpbOff + 11, true) || 512;
  const sectorsPerCluster = disk[bpbOff + 13];
  const reservedSectors = dv.getUint16(bpbOff + 14, true);
  const numFats = disk[bpbOff + 16];
  const rootEntryCount = dv.getUint16(bpbOff + 17, true);
  const sectorsPerFat16 = dv.getUint16(bpbOff + 22, true);

  if (!sectorsPerCluster || !sectorsPerFat16 || !rootEntryCount) return null;

  const rootDirSectors = Math.ceil((rootEntryCount * 32) / bytesPerSector);
  const fatOffset = bpbOff + reservedSectors * bytesPerSector;
  const rootDirOffset = fatOffset + numFats * sectorsPerFat16 * bytesPerSector;
  const dataAreaOffset = rootDirOffset + rootDirSectors * bytesPerSector;
  const clusterBytes = sectorsPerCluster * bytesPerSector;

  return {
    disk,
    dv,
    bytesPerSector,
    sectorsPerCluster,
    fatOffset,
    rootDirOffset,
    rootDirSectors,
    dataAreaOffset,
    clusterBytes,
  };
}

function walkFat16Entries(
  layout: ParsedFat16Layout,
  onFile: (info: {
    relPath: string;
    firstCluster: number;
    fileSize: number;
    writeTime: number;
    writeDate: number;
    readBytes: () => Uint8Array;
    hashBytes: () => number;
  }) => void,
): void {
  const { disk, dv, fatOffset, rootDirOffset, rootDirSectors, bytesPerSector, dataAreaOffset, clusterBytes } =
    layout;

  function readFatEntry(cluster: number): number {
    const off = fatOffset + cluster * 2;
    if (off + 2 > disk.byteLength) return 0xffff;
    return dv.getUint16(off, true);
  }

  function readClusterChain(startCluster: number, maxBytes?: number): Uint8Array {
    if (startCluster < 2) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    const visited = new Set<number>();
    let cur = startCluster;
    let total = 0;

    while (cur >= 2 && cur < 0xfff8 && !visited.has(cur)) {
      visited.add(cur);
      const off = dataAreaOffset + (cur - 2) * clusterBytes;
      if (off < 0 || off + clusterBytes > disk.byteLength) break;
      chunks.push(disk.subarray(off, off + clusterBytes));
      total += clusterBytes;
      if (maxBytes !== undefined && total >= maxBytes) break;
      cur = readFatEntry(cur);
    }

    const finalLen = maxBytes !== undefined ? Math.min(total, maxBytes) : total;
    const out = new Uint8Array(finalLen);
    let pos = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.byteLength, finalLen - pos);
      if (take <= 0) break;
      out.set(chunk.subarray(0, take), pos);
      pos += take;
    }
    return out;
  }

  function hashClusterChain(startCluster: number, fileSize: number): number {
    if (startCluster < 2 || fileSize <= 0) return 0x811c9dc5;
    let h = 0x811c9dc5;
    const visited = new Set<number>();
    let cur = startCluster;
    let remaining = fileSize;

    while (cur >= 2 && cur < 0xfff8 && remaining > 0 && !visited.has(cur)) {
      visited.add(cur);
      const off = dataAreaOffset + (cur - 2) * clusterBytes;
      if (off < 0 || off + clusterBytes > disk.byteLength) break;
      const take = Math.min(clusterBytes, remaining);
      h = fnv1aUpdate(h, disk.subarray(off, off + take));
      remaining -= take;
      cur = readFatEntry(cur);
    }
    return h;
  }

  function walkDirectory(dirBytes: Uint8Array, prefix: string, depth: number): void {
    if (depth > 32) return;
    let lfnChunks: Array<{ seq: number; text: string }> = [];
    let lfnExpectedChecksum = -1;

    for (let off = 0; off + 32 <= dirBytes.byteLength; off += 32) {
      const entry = dirBytes.subarray(off, off + 32);
      const firstByte = entry[0];

      if (firstByte === 0x00) break;
      if (firstByte === 0xe5) {
        lfnChunks = [];
        lfnExpectedChecksum = -1;
        continue;
      }

      const attr = entry[11];
      if (attr === ATTR_LFN) {
        const seq = firstByte & 0x1f;
        const isFirst = (firstByte & 0x40) !== 0;
        if (isFirst) {
          lfnChunks = [];
          lfnExpectedChecksum = entry[13];
        }
        if (entry[13] === lfnExpectedChecksum) {
          lfnChunks.push({ seq, text: decodeLfnChunk(entry) });
        } else {
          lfnChunks = [];
          lfnExpectedChecksum = -1;
        }
        continue;
      }

      if ((attr & ATTR_VOLUME_ID) !== 0) {
        lfnChunks = [];
        lfnExpectedChecksum = -1;
        continue;
      }

      const short11 = entry.subarray(0, 11);
      const shortName = decodeShortName(entry);
      let fileName = shortName;
      if (lfnChunks.length > 0 && lfnChecksum(short11) === lfnExpectedChecksum) {
        lfnChunks.sort((a, b) => a.seq - b.seq);
        const assembled = lfnChunks.map((c) => c.text).join("").trim();
        if (assembled) fileName = assembled;
      }
      lfnChunks = [];
      lfnExpectedChecksum = -1;

      if (fileName === "." || fileName === "..") continue;

      const entryDv = new DataView(entry.buffer, entry.byteOffset, 32);
      const writeTime = entryDv.getUint16(22, true);
      const writeDate = entryDv.getUint16(24, true);
      const firstCluster = entryDv.getUint16(26, true);
      const fileSize = entryDv.getUint32(28, true);
      const relPath = prefix ? `${prefix}/${fileName}` : fileName;

      if ((attr & ATTR_DIRECTORY) !== 0) {
        const subDirBytes = readClusterChain(firstCluster);
        walkDirectory(subDirBytes, relPath, depth + 1);
      } else {
        onFile({
          relPath,
          firstCluster,
          fileSize,
          writeTime,
          writeDate,
          readBytes: () => (fileSize > 0 ? readClusterChain(firstCluster, fileSize) : new Uint8Array(0)),
          hashBytes: () => hashClusterChain(firstCluster, fileSize),
        });
      }
    }
  }

  const rootBytes = disk.subarray(rootDirOffset, rootDirOffset + rootDirSectors * bytesPerSector);
  walkDirectory(rootBytes, "", 0);
}

/**
 * Build a lightweight baseline index directly from a FAT16 ArrayBuffer with zero file copying.
 */
export function buildFat16BaselineFromBuffer(buffer: ArrayBuffer): Map<string, Fat16FileSignature> {
  const baseline = new Map<string, Fat16FileSignature>();
  const layout = parseFat16Layout(buffer);
  if (!layout) return baseline;

  walkFat16Entries(layout, (info) => {
    const upper = info.relPath.toUpperCase();
    if (isIgnoredSystemRelPath(upper)) return;
    baseline.set(upper, {
      origPath: info.relPath,
      size: info.fileSize,
      // Skip hashing huge static assets (>2MB) at baseline capture; detect changes via metadata first
      hash: info.fileSize <= FAST_HASH_ALWAYS_MAX_BYTES ? info.hashBytes() : -1,
      writeTime: info.writeTime,
      writeDate: info.writeDate,
      firstCluster: info.firstCluster,
    });
  });

  return baseline;
}

/**
 * Build a lightweight baseline index from virtual file entries (used after packing a fresh FAT16 disk).
 */
export function buildFat16BaselineFromEntries(
  entries: VirtualFileEntry[],
  packedBuffer?: ArrayBuffer,
): Map<string, Fat16FileSignature> {
  if (packedBuffer) {
    // Reading back from the freshly built buffer captures exact FAT16 writeTime/writeDate/firstCluster too!
    const fromBuf = buildFat16BaselineFromBuffer(packedBuffer);
    // Preserve exact original casing of relPath from source entries
    const origCase = new Map<string, string>();
    for (const e of entries) {
      origCase.set(e.relPath.toUpperCase(), e.relPath);
    }
    for (const [upper, sig] of fromBuf.entries()) {
      const orig = origCase.get(upper);
      if (orig) sig.origPath = orig;
    }
    return fromBuf;
  }

  const baseline = new Map<string, Fat16FileSignature>();
  for (const e of entries) {
    const upper = e.relPath.toUpperCase();
    if (isIgnoredSystemRelPath(upper)) continue;
    baseline.set(upper, {
      origPath: e.relPath,
      size: e.data.byteLength,
      hash: e.data.byteLength <= FAST_HASH_ALWAYS_MAX_BYTES ? computeBytesHash(e.data) : -1,
    });
  }
  return baseline;
}

/**
 * Fast, low-allocation diff of a live FAT16 ArrayBuffer against a baseline index.
 * Also reports whether the game exit sentinel file (`.__EXIT__`) was written on D:.
 */
export function diffFat16BufferFast(
  buffer: ArrayBuffer,
  baseline: Map<string, Fat16FileSignature>,
): { changed: ChangedFileItem[]; hasExitSentinel: boolean } {
  const changed: ChangedFileItem[] = [];
  let hasExitSentinel = false;
  const layout = parseFat16Layout(buffer);
  if (!layout) return { changed, hasExitSentinel };

  walkFat16Entries(layout, (info) => {
    const upper = info.relPath.toUpperCase();
    if (upper === ".__EXIT__") {
      hasExitSentinel = true;
      return;
    }
    if (isIgnoredSystemRelPath(upper)) return;

    const base = baseline.get(upper);
    if (!base) {
      const data = info.readBytes();
      changed.push({
        relPath: info.relPath,
        data,
        status: "created",
        hash: computeBytesHash(data),
        writeTime: info.writeTime,
        writeDate: info.writeDate,
        firstCluster: info.firstCluster,
      });
      return;
    }

    if (info.fileSize !== base.size) {
      const data = info.readBytes();
      changed.push({
        relPath: base.origPath,
        data,
        status: "modified",
        hash: computeBytesHash(data),
        writeTime: info.writeTime,
        writeDate: info.writeDate,
        firstCluster: info.firstCluster,
      });
      return;
    }

    // For files <= 2MB (all save files), always verify content hash (handles 2-second DOS timestamp granularity)
    if (info.fileSize <= FAST_HASH_ALWAYS_MAX_BYTES) {
      const currentHash = info.hashBytes();
      if (base.hash === -1 || currentHash !== base.hash) {
        const data = info.readBytes();
        changed.push({
          relPath: base.origPath,
          data,
          status: "modified",
          hash: currentHash,
          writeTime: info.writeTime,
          writeDate: info.writeDate,
          firstCluster: info.firstCluster,
        });
      }
      return;
    }

    // For huge files (> 2MB), check FAT metadata first to avoid scanning 300MB unnecessarily
    const metaChanged =
      (base.writeTime !== undefined && info.writeTime !== base.writeTime) ||
      (base.writeDate !== undefined && info.writeDate !== base.writeDate) ||
      (base.firstCluster !== undefined && info.firstCluster !== base.firstCluster);

    if (metaChanged) {
      const currentHash = info.hashBytes();
      if (base.hash === -1 || currentHash !== base.hash) {
        const data = info.readBytes();
        changed.push({
          relPath: base.origPath,
          data,
          status: "modified",
          hash: currentHash,
          writeTime: info.writeTime,
          writeDate: info.writeDate,
          firstCluster: info.firstCluster,
        });
      }
    }
  });

  return { changed, hasExitSentinel };
}

/**
 * Diff extracted FAT16 files against the original game folder snapshot (case-insensitive path matching).
 */
export function diffVirtualFiles(
  initialFiles: Map<string, Uint8Array>,
  currentFiles: Map<string, Uint8Array>,
): ChangedFileItem[] {
  const initialUpperMap = new Map<string, { origPath: string; data: Uint8Array }>();
  for (const [relPath, data] of initialFiles.entries()) {
    initialUpperMap.set(relPath.toUpperCase(), { origPath: relPath, data });
  }

  const changed: ChangedFileItem[] = [];
  for (const [relPath, data] of currentFiles.entries()) {
    const key = relPath.toUpperCase();
    // Skip Windows system junk folders if Windows creates RECYCLED / SYSTEM VOLUME INFORMATION on D:
    if (isIgnoredSystemRelPath(key)) {
      continue;
    }

    const orig = initialUpperMap.get(key);
    if (!orig) {
      changed.push({ relPath, data, status: "created" });
    } else if (!bytesEqual(orig.data, data)) {
      changed.push({ relPath: orig.origPath, data, status: "modified" });
    }
  }

  return changed;
}
