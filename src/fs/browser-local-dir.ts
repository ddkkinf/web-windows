/* eslint-disable @typescript-eslint/no-explicit-any */
import { CdAudioTrackInfo, OsImageConfig, WindowsGameConfig } from "../config/catalog";
import { VirtualFileEntry } from "./fat16-image";

const HANDLE_DB_NAME = "web-windows-local-handles";
const HANDLE_STORE_NAME = "handles";
const ROOT_HANDLE_KEY = "root-windows-dir";

const COVER_CANDIDATES = [
  "cover.png",
  "cover.jpg",
  "cover.jpeg",
  "cover.webp",
  "thumbnail.png",
];

const OS_IMAGE_EXTS = [".img", ".vhd", ".raw", ".bin", ".iso", ".flp", ".ima"];

const HELPER_BINARIES = new Set([
  "UNINST.EXE",
  "UNINSTALL.EXE",
  "UNINS000.EXE",
  "SETUP.EXE",
  "INSTALL.EXE",
  "DXSETUP.EXE",
  "AUTORUN.EXE",
]);

function getExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function getBaseName(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] || relPath;
}

function isExecutable(relPath: string): boolean {
  const ext = getExt(relPath);
  return ext === ".exe" || ext === ".bat" || ext === ".com";
}

function inferOsKind(fileName: string, size: number): "hda" | "cdrom" | "fda" {
  const ext = getExt(fileName);
  if (ext === ".iso") return "cdrom";
  if (ext === ".flp" || ext === ".ima" || (ext === ".img" && size <= 2_949_120)) {
    return "fda";
  }
  return "hda";
}

function inferOsLabelAndRam(fileName: string): { name: string; ramMb: number } {
  const lower = fileName.toLowerCase();
  const base = fileName.replace(/\.[^.]+$/, "");
  if (lower.includes("98")) return { name: `Windows 98 (${base})`, ramMb: 64 };
  if (lower.includes("me")) return { name: `Windows ME (${base})`, ramMb: 128 };
  if (lower.includes("95")) return { name: `Windows 95 (${base})`, ramMb: 64 };
  if (lower.includes("2000") || lower.includes("nt")) return { name: `Windows NT/2000 (${base})`, ramMb: 128 };
  if (lower.includes("31") || lower.includes("3.1")) return { name: `Windows 3.1 (${base})`, ramMb: 32 };
  if (lower.includes("dos")) return { name: `DOS (${base})`, ramMb: 32 };
  return { name: base, ramMb: 128 };
}

async function detectExeFormatFromFile(file: File): Promise<"win16" | "win32" | "dos" | undefined> {
  try {
    const buf = await file.slice(0, 64).arrayBuffer();
    const dv = new DataView(buf);
    if (buf.byteLength < 64 || dv.getUint8(0) !== 0x4d || dv.getUint8(1) !== 0x5a) return undefined;
    const lfanew = dv.getUint32(0x3c, true);
    if (lfanew < 64 || lfanew + 4 > file.size) return "dos";
    const sigBuf = await file.slice(lfanew, lfanew + 4).arrayBuffer();
    const s = new Uint8Array(sigBuf);
    if (s[0] === 0x50 && s[1] === 0x45) return "win32";
    if (s[0] === 0x4e && s[1] === 0x45) return "win16";
    return "dos";
  } catch {
    return undefined;
  }
}

function pickDefaultEntry(executables: string[]): string | undefined {
  if (executables.length === 0) return undefined;
  const rootExecs = executables.filter((e) => !e.includes("/"));
  const pool = rootExecs.length > 0 ? rootExecs : executables;
  const nonHelper = pool.filter((e) => !HELPER_BINARIES.has(getBaseName(e).toUpperCase()));
  const candidates = nonHelper.length > 0 ? nonHelper : pool;
  return candidates.find((e) => e.toUpperCase().endsWith(".EXE")) || candidates[0];
}

// Active handles in memory
let activeOsDirHandle: any | null = null;
const osFileHandles = new Map<string, any>();
const gameDirHandles = new Map<string, any>();
const gameSpecialFileHandles = new Map<string, { cdrom?: any; disk?: any }>();
const fallbackGameFiles = new Map<string, Map<string, File>>();

export function hasFileSystemAccessApi(): boolean {
  return typeof window !== "undefined" && "showDirectoryPicker" in window;
}

export function getBrowserGameDirHandle(gameId: string): any | undefined {
  return gameDirHandles.get(gameId);
}

export async function getBrowserGameCdromFile(gameId: string): Promise<File | undefined> {
  const rec = gameSpecialFileHandles.get(gameId);
  if (rec?.cdrom) {
    return await rec.cdrom.getFile();
  }
  const map = fallbackGameFiles.get(gameId);
  if (map) {
    for (const [rel, f] of map.entries()) {
      if (rel.toLowerCase().endsWith(".iso")) return f;
    }
  }
  return undefined;
}

export async function getBrowserGameStandaloneDiskFile(gameId: string): Promise<File | undefined> {
  const rec = gameSpecialFileHandles.get(gameId);
  if (rec?.disk) {
    return await rec.disk.getFile();
  }
  const map = fallbackGameFiles.get(gameId);
  if (map) {
    for (const [rel, f] of map.entries()) {
      const ext = getExt(rel);
      if ((ext === ".img" || ext === ".vhd") && f.size > 4 * 1024 * 1024) return f;
    }
  }
  return undefined;
}

export async function getBrowserOsFile(osId: string): Promise<File | undefined> {
  const handle = osFileHandles.get(osId);
  if (handle) {
    return await handle.getFile();
  }
  return undefined;
}

async function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(HANDLE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(HANDLE_STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function savePersistedRootDirHandle(handle: any): Promise<void> {
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE_NAME, "readwrite");
      tx.objectStore(HANDLE_STORE_NAME).put(handle, ROOT_HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

export async function loadPersistedRootDirHandle(): Promise<any | null> {
  try {
    const db = await openHandleDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(HANDLE_STORE_NAME, "readonly");
      const req = tx.objectStore(HANDLE_STORE_NAME).get(ROOT_HANDLE_KEY);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function clearPersistedRootDirHandle(): Promise<void> {
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(HANDLE_STORE_NAME, "readwrite");
      tx.objectStore(HANDLE_STORE_NAME).delete(ROOT_HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore
  }
}

async function collectDirHandleFiles(
  dirHandle: any,
  prefix = "",
): Promise<Array<{ relPath: string; fileHandle: any }>> {
  const results: Array<{ relPath: string; fileHandle: any }> = [];
  for await (const [name, entry] of dirHandle.entries()) {
    if (name.startsWith(".")) continue;
    const relPath = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "directory") {
      const nested = await collectDirHandleFiles(entry, relPath);
      results.push(...nested);
    } else if (entry.kind === "file") {
      results.push({ relPath, fileHandle: entry });
    }
  }
  return results;
}

async function scanBrowserCdAudio(
  dirHandle: any,
): Promise<{ tracks: CdAudioTrackInfo[]; volumeLabel?: string } | undefined> {
  try {
    const cdDir = await dirHandle.getDirectoryHandle(".cdaudio", { create: false });
    let manifest:
      | { volumeLabel?: string; tracks?: Array<{ track: number; file: string; durationSec?: number }> }
      | undefined;
    try {
      const fh = await cdDir.getFileHandle("tracks.json", { create: false });
      const f: File = await fh.getFile();
      manifest = JSON.parse(await f.text());
    } catch {
      // No manifest, fall back to audio files sorted naturally
    }

    if (manifest && Array.isArray(manifest.tracks) && manifest.tracks.length > 0) {
      const tracks: CdAudioTrackInfo[] = [];
      for (const item of manifest.tracks) {
        try {
          const fh = await cdDir.getFileHandle(item.file, { create: false });
          const f: File = await fh.getFile();
          tracks.push({
            track: Number(item.track),
            fileName: item.file,
            url: URL.createObjectURL(f),
            durationSec: typeof item.durationSec === "number" && item.durationSec > 0 ? item.durationSec : 180,
          });
        } catch {
          // Skip missing file
        }
      }
      tracks.sort((a, b) => a.track - b.track);
      if (tracks.length > 0) {
        return { tracks, volumeLabel: manifest.volumeLabel };
      }
    }

    const audioExts = new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac"]);
    const audioFiles: Array<{ name: string; file: File }> = [];
    for await (const [name, entry] of cdDir.entries()) {
      if (name.startsWith(".") || entry.kind !== "file") continue;
      if (!audioExts.has(getExt(name))) continue;
      audioFiles.push({ name, file: await entry.getFile() });
    }
    audioFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    if (audioFiles.length === 0) return undefined;
    return {
      volumeLabel: manifest?.volumeLabel,
      tracks: audioFiles.map((af, idx) => ({
        track: idx + 2,
        fileName: af.name,
        url: URL.createObjectURL(af.file),
        durationSec: 180,
      })),
    };
  } catch {
    return undefined;
  }
}

async function hasSnapshotInDir(dirHandle: any, subDir: string, fileName: string): Promise<{ exists: boolean; size?: number }> {
  try {
    const stateDir = await dirHandle.getDirectoryHandle(subDir, { create: false });
    const fh = await stateDir.getFileHandle(fileName, { create: false });
    const f: File = await fh.getFile();
    return { exists: true, size: f.size };
  } catch {
    return { exists: false };
  }
}

async function scanOsSubdirectory(osDirHandle: any, parentName: string): Promise<OsImageConfig[]> {
  activeOsDirHandle = osDirHandle;
  const images: OsImageConfig[] = [];

  for await (const [name, entry] of osDirHandle.entries()) {
    if (name.startsWith(".") || entry.kind !== "file") continue;
    if (!OS_IMAGE_EXTS.includes(getExt(name))) continue;

    try {
      const file: File = await entry.getFile();
      const kind = inferOsKind(name, file.size);
      const { name: label, ramMb } = inferOsLabelAndRam(name);
      const snap = await hasSnapshotInDir(osDirHandle, ".states", `${name}.v86state`);

      osFileHandles.set(name, entry);
      images.push({
        id: name,
        name: label,
        fileName: name,
        size: file.size,
        kind,
        recommendedRamMb: ramMb,
        file,
        localPath: `${parentName}/_os/${name}`,
        hasSnapshot: snap.exists,
        snapshotSize: snap.size,
        sourceType: "browser-dir",
      });
    } catch {
      // Skip unreadable file
    }
  }

  images.sort((a, b) => a.name.localeCompare(b.name, "ko"));
  return images;
}

async function buildGameFromDirHandle(
  id: string,
  dirHandle: any,
  parentName: string,
): Promise<(WindowsGameConfig & { _order: number }) | null> {
  const allEntries = await collectDirHandleFiles(dirHandle);
  if (allEntries.length === 0) return null;

  let customMeta: Record<string, any> = {};
  const metaEntry = allEntries.find((e) => e.relPath.toLowerCase() === "game.json");
  if (metaEntry) {
    try {
      const f: File = await metaEntry.fileHandle.getFile();
      customMeta = JSON.parse(await f.text());
    } catch {
      // ignore
    }
  }

  let coverImage: string | undefined;
  for (const candidate of COVER_CANDIDATES) {
    const found = allEntries.find((e) => e.relPath.toLowerCase() === candidate);
    if (found) {
      try {
        const f: File = await found.fileHandle.getFile();
        coverImage = URL.createObjectURL(f);
        break;
      } catch {
        // ignore
      }
    }
  }

  const contentEntries = allEntries.filter((e) => {
    const lower = e.relPath.toLowerCase();
    return lower !== "game.json" && !COVER_CANDIDATES.includes(lower);
  });

  if (contentEntries.length === 0) return null;

  let cdromEntry: { relPath: string; fileHandle: any; size: number } | undefined;
  let diskEntry: { relPath: string; fileHandle: any; size: number } | undefined;
  let totalSize = 0;
  let folderFilesSize = 0;
  let hasFolderFiles = false;
  const executables: string[] = [];

  for (const item of contentEntries) {
    const f: File = await item.fileHandle.getFile();
    totalSize += f.size;
    const ext = getExt(item.relPath);
    if (ext === ".iso") {
      if (
        !cdromEntry ||
        (customMeta.cdrom && item.relPath.toLowerCase() === String(customMeta.cdrom).toLowerCase())
      ) {
        cdromEntry = { ...item, size: f.size };
      }
      continue;
    }
    if ((ext === ".img" || ext === ".vhd") && f.size > 4 * 1024 * 1024) {
      if (!diskEntry) {
        diskEntry = { ...item, size: f.size };
      }
      continue;
    }
    hasFolderFiles = true;
    folderFilesSize += f.size;
    if (isExecutable(item.relPath)) {
      executables.push(item.relPath);
    }
  }

  const entry = customMeta.entry || pickDefaultEntry(executables);
  const orderedExecs = entry
    ? [entry, ...executables.filter((e) => e.toUpperCase() !== entry.toUpperCase())]
    : executables;

  const isStandalone =
    customMeta.bootMode === "standalone-hda" ||
    (Boolean(diskEntry) && executables.length === 0 && !cdromEntry);

  const snap = await hasSnapshotInDir(dirHandle, ".state", "quick.v86state");
  const cdAudio = await scanBrowserCdAudio(dirHandle);

  let exeFormat: "win16" | "win32" | "dos" | undefined;
  if (entry) {
    const entryItem = contentEntries.find((e) => e.relPath.toUpperCase() === entry.toUpperCase());
    if (entryItem) {
      const entryFile: File = await entryItem.fileHandle.getFile();
      exeFormat = await detectExeFormatFromFile(entryFile);
    }
  }

  gameDirHandles.set(id, dirHandle);
  gameSpecialFileHandles.set(id, {
    cdrom: cdromEntry?.fileHandle,
    disk: isStandalone ? diskEntry?.fileHandle : undefined,
  });

  return {
    id,
    title: customMeta.title || id,
    originalTitle: customMeta.originalTitle,
    version: customMeta.version,
    releaseYear: customMeta.releaseYear,
    developer: customMeta.developer,
    genre: customMeta.genre || (cdromEntry ? "Windows CD-ROM 게임" : "Windows 게임"),
    description: customMeta.description || `${parentName}/${id} 로컬 폴더 Windows 게임`,
    entry,
    executables: orderedExecs,
    cdromFile: cdromEntry?.relPath,
    cdromSize: cdromEntry?.size,
    cdAudioTracks: cdAudio?.tracks,
    cdAudioVolumeLabel: cdAudio?.volumeLabel,
    standaloneDiskFile: isStandalone ? diskEntry?.relPath : undefined,
    standaloneDiskSize: isStandalone ? diskEntry?.size : undefined,
    hasFolderFiles,
    folderFilesSize,
    osImage: customMeta.osImage,
    ramMb: customMeta.ramMb,
    vgaRamMb: customMeta.vgaRamMb,
    bpp: customMeta.bpp ?? (exeFormat === "win16" ? 8 : undefined),
    resolution: customMeta.resolution ?? (exeFormat === "win16" ? "640x480" : undefined),
    exeFormat,
    bootMode: isStandalone ? "standalone-hda" : "os-plus-hdb",
    coverImage,
    badge:
      customMeta.badge ||
      (isStandalone ? "단독 VM 이미지" : cdromEntry ? "CD-ROM + D:" : "D: 드라이브 마운트"),
    category: customMeta.category,
    sourceType: "browser-dir",
    localPath: `${parentName}/${id}`,
    totalSize,
    hasSnapshot: snap.exists,
    snapshotSize: snap.size,
    _order: customMeta.order ?? 999,
  };
}

export async function scanWindowsDirectoryHandle(rootHandle: any): Promise<{
  displayDir: string;
  osImages: OsImageConfig[];
  games: WindowsGameConfig[];
}> {
  activeOsDirHandle = null;
  osFileHandles.clear();
  gameDirHandles.clear();
  gameSpecialFileHandles.clear();
  fallbackGameFiles.clear();

  let osImages: OsImageConfig[] = [];
  const games: Array<WindowsGameConfig & { _order: number }> = [];

  for await (const [name, entry] of rootHandle.entries()) {
    if (name.startsWith(".")) continue;
    if (entry.kind === "directory") {
      if (name === "_os" || name === "os") {
        const scannedOs = await scanOsSubdirectory(entry, rootHandle.name);
        osImages = [...osImages, ...scannedOs];
        continue;
      }
      const game = await buildGameFromDirHandle(name, entry, rootHandle.name);
      if (game) {
        games.push(game);
      }
    } else if (entry.kind === "file" && name.toLowerCase().endsWith(".iso")) {
      const f: File = await entry.getFile();
      gameSpecialFileHandles.set(name, { cdrom: entry });
      games.push({
        id: name,
        title: name.slice(0, -4),
        genre: "Windows CD-ROM (.iso)",
        description: `${rootHandle.name}/${name} 로컬 ISO 디스크`,
        executables: [],
        cdromFile: name,
        cdromSize: f.size,
        hasFolderFiles: false,
        folderFilesSize: 0,
        bootMode: "os-plus-hdb",
        badge: "로컬 ISO",
        sourceType: "browser-dir",
        localPath: `${rootHandle.name}/${name}`,
        totalSize: f.size,
        hasSnapshot: false,
        _order: 999,
      });
    }
  }

  games.sort((a, b) => {
    if (a._order !== b._order) return a._order - b._order;
    return a.title.localeCompare(b.title, "ko");
  });

  await savePersistedRootDirHandle(rootHandle);

  return {
    displayDir: rootHandle.name,
    osImages,
    games: games.map(({ _order, ...rest }) => rest),
  };
}

/**
 * Read all writable game files from a browser-picked directory to pack into FAT16 D:
 */
export async function readBrowserGameFolderFiles(
  gameId: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<VirtualFileEntry[]> {
  const dirHandle = gameDirHandles.get(gameId);
  if (dirHandle) {
    const entries = await collectDirHandleFiles(dirHandle);
    const filtered: Array<{ relPath: string; file: File }> = [];
    let totalBytes = 0;

    for (const item of entries) {
      const lower = item.relPath.toLowerCase();
      if (lower === "game.json" || COVER_CANDIDATES.includes(lower)) continue;
      const ext = getExt(lower);
      if (ext === ".iso") continue;
      const f: File = await item.fileHandle.getFile();
      if ((ext === ".img" || ext === ".vhd") && f.size > 4 * 1024 * 1024) continue;
      filtered.push({ relPath: item.relPath, file: f });
      totalBytes += f.size;
    }

    const result: VirtualFileEntry[] = [];
    let loaded = 0;
    for (const item of filtered) {
      const buf = await item.file.arrayBuffer();
      loaded += buf.byteLength;
      onProgress?.(loaded, totalBytes);
      result.push({
        relPath: item.relPath,
        data: new Uint8Array(buf),
        mtimeMs: item.file.lastModified,
      });
    }
    return result;
  }

  const fileMap = fallbackGameFiles.get(gameId);
  if (fileMap) {
    const result: VirtualFileEntry[] = [];
    for (const [relPath, file] of fileMap.entries()) {
      const lower = relPath.toLowerCase();
      if (lower === "game.json" || COVER_CANDIDATES.includes(lower) || lower.endsWith(".iso")) {
        continue;
      }
      const buf = await file.arrayBuffer();
      result.push({
        relPath,
        data: new Uint8Array(buf),
        mtimeMs: file.lastModified,
      });
    }
    return result;
  }

  throw new Error("선택된 로컬 게임 폴더 핸들을 찾을 수 없습니다.");
}

async function getSubDirHandle(rootHandle: any, dirParts: string[], create: boolean): Promise<any> {
  let current = rootHandle;
  for (const part of dirParts) {
    current = await current.getDirectoryHandle(part, { create });
  }
  return current;
}

async function findCaseInsensitiveEntryName(dirHandle: any, targetName: string): Promise<string> {
  const upper = targetName.toUpperCase();
  for await (const [name] of dirHandle.entries()) {
    if (name.toUpperCase() === upper) return name;
  }
  return targetName;
}

/**
 * Write a synced save file (or cover.png) back to the browser-picked game folder.
 */
export async function writeBrowserGameFile(
  gameId: string,
  relPath: string,
  bytes: Uint8Array,
): Promise<{ ok: boolean; relPath: string }> {
  const dirHandle = gameDirHandles.get(gameId);
  if (!dirHandle) {
    throw new Error("로컬 폴더 쓰기 권한이 없습니다.");
  }

  const parts = relPath.replace(/^\/+/, "").split("/").filter(Boolean);
  const fileName = parts.pop()!;
  const targetDir = await getSubDirHandle(dirHandle, parts, true);
  const actualName = await findCaseInsensitiveEntryName(targetDir, fileName);

  // Back up original file once into .initial-backup/
  if (actualName.toLowerCase() !== "cover.png") {
    try {
      const existingHandle = await targetDir.getFileHandle(actualName, { create: false });
      const existingFile: File = await existingHandle.getFile();
      const backupRoot = await dirHandle.getDirectoryHandle(".initial-backup", { create: true });
      const backupDir = await getSubDirHandle(backupRoot, parts, true);
      try {
        await backupDir.getFileHandle(actualName, { create: false });
      } catch {
        const bf = await backupDir.getFileHandle(actualName, { create: true });
        const w = await bf.createWritable();
        await w.write(await existingFile.arrayBuffer());
        await w.close();
      }
    } catch {
      // Newly created file; no prior original to back up
    }
  }

  const fileHandle = await targetDir.getFileHandle(actualName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(bytes);
  await writable.close();

  return { ok: true, relPath: [...parts, actualName].join("/") };
}

export async function resetBrowserGameFiles(gameId: string): Promise<void> {
  const dirHandle = gameDirHandles.get(gameId);
  if (!dirHandle) {
    throw new Error("로컬 폴더 핸들을 찾을 수 없습니다.");
  }
  try {
    const backupRoot = await dirHandle.getDirectoryHandle(".initial-backup", { create: false });
    const backups = await collectDirHandleFiles(backupRoot);
    for (const item of backups) {
      const file: File = await item.fileHandle.getFile();
      const parts = item.relPath.split("/").filter(Boolean);
      const fileName = parts.pop()!;
      const targetDir = await getSubDirHandle(dirHandle, parts, true);
      const destHandle = await targetDir.getFileHandle(fileName, { create: true });
      const writable = await destHandle.createWritable();
      await writable.write(await file.arrayBuffer());
      await writable.close();
    }
  } catch {
    // No .initial-backup folder; still delete live save-state
  }
  await deleteBrowserGameSaveState(gameId);
}

export async function saveBrowserGameSaveState(
  gameId: string,
  bytes: Uint8Array,
  slot = 0,
): Promise<void> {
  const dirHandle = gameDirHandles.get(gameId);
  if (!dirHandle) throw new Error("로컬 게임 폴더 쓰기 권한이 없습니다.");
  const stateDir = await dirHandle.getDirectoryHandle(".state", { create: true });
  const fname = slot === 0 ? "save.v86state.gz" : `slot-${slot}.v86state.gz`;
  const fh = await stateDir.getFileHandle(fname, { create: true });
  const writable = await fh.createWritable();
  await writable.write(bytes);
  await writable.close();
}

export async function loadBrowserGameSaveState(
  gameId: string,
  slot = 0,
): Promise<ArrayBuffer | null> {
  try {
    const dirHandle = gameDirHandles.get(gameId);
    if (!dirHandle) return null;
    const stateDir = await dirHandle.getDirectoryHandle(".state", { create: false });
    const fname = slot === 0 ? "save.v86state.gz" : `slot-${slot}.v86state.gz`;
    const fh = await stateDir.getFileHandle(fname, { create: false });
    const f: File = await fh.getFile();
    return f.arrayBuffer();
  } catch {
    return null;
  }
}

export async function deleteBrowserGameSaveState(gameId: string, slot = 0): Promise<void> {
  try {
    const dirHandle = gameDirHandles.get(gameId);
    if (!dirHandle) return;
    const stateDir = await dirHandle.getDirectoryHandle(".state", { create: false });
    const fname = slot === 0 ? "save.v86state.gz" : `slot-${slot}.v86state.gz`;
    await stateDir.removeEntry(fname);
  } catch {
    // Ignore if absent
  }
}

export async function loadBrowserGameSlotsManifest(
  gameId: string,
): Promise<Record<string, { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }>> {
  const out: Record<
    string,
    { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }
  > = {};
  try {
    const dirHandle = gameDirHandles.get(gameId);
    if (!dirHandle) return out;
    const stateDir = await dirHandle.getDirectoryHandle(".state", { create: false });
    try {
      const mh = await stateDir.getFileHandle("slots.json", { create: false });
      const mf: File = await mh.getFile();
      Object.assign(out, JSON.parse(await mf.text()));
    } catch {
      // No slots.json yet
    }
    for (let s = 0; s <= 4; s++) {
      const fname = s === 0 ? "save.v86state.gz" : `slot-${s}.v86state.gz`;
      try {
        const fh = await stateDir.getFileHandle(fname, { create: false });
        const f: File = await fh.getFile();
        if (!out[String(s)]) {
          out[String(s)] = { slot: s, savedAt: f.lastModified, bytes: f.size };
        } else {
          out[String(s)].bytes = f.size;
        }
      } catch {
        delete out[String(s)];
      }
    }
  } catch {
    // ignore
  }
  return out;
}

export async function saveBrowserGameSlotsManifest(
  gameId: string,
  manifest: Record<string, { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }>,
): Promise<void> {
  try {
    const dirHandle = gameDirHandles.get(gameId);
    if (!dirHandle) return;
    const stateDir = await dirHandle.getDirectoryHandle(".state", { create: true });
    const fh = await stateDir.getFileHandle("slots.json", { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify(manifest));
    await w.close();
  } catch {
    // ignore
  }
}

export async function saveBrowserGameSnapshot(
  gameId: string,
  stateBuffer: ArrayBuffer,
): Promise<void> {
  const dirHandle = gameDirHandles.get(gameId);
  if (!dirHandle) throw new Error("로컬 게임 폴더 쓰기 권한이 없습니다.");
  const stateDir = await dirHandle.getDirectoryHandle(".state", { create: true });
  const fh = await stateDir.getFileHandle("quick.v86state", { create: true });
  const writable = await fh.createWritable();
  await writable.write(stateBuffer);
  await writable.close();
}

export async function loadBrowserGameSnapshot(gameId: string): Promise<ArrayBuffer> {
  const dirHandle = gameDirHandles.get(gameId);
  if (!dirHandle) throw new Error("로컬 게임 폴더 핸들을 찾을 수 없습니다.");
  const stateDir = await dirHandle.getDirectoryHandle(".state", { create: false });
  const fh = await stateDir.getFileHandle("quick.v86state", { create: false });
  const f: File = await fh.getFile();
  return f.arrayBuffer();
}

export async function checkBrowserGameSnapshotFreshness(
  gameId: string,
): Promise<{ isStale: boolean; newerFiles: string[] }> {
  try {
    const dirHandle = gameDirHandles.get(gameId);
    if (!dirHandle) return { isStale: false, newerFiles: [] };
    const stateDir = await dirHandle.getDirectoryHandle(".state", { create: false });
    const snapHandle = await stateDir.getFileHandle("quick.v86state", { create: false });
    const snapFile: File = await snapHandle.getFile();
    const snapMtime = snapFile.lastModified;

    const allFiles = await collectDirHandleFiles(dirHandle);
    const newerFiles: string[] = [];
    for (const item of allFiles) {
      const lower = item.relPath.toLowerCase();
      if (
        lower === "game.json" ||
        lower === "autorun.bat" ||
        lower === "cover.png" ||
        lower === "cover.jpg" ||
        lower === "cover.jpeg" ||
        lower === "cover.webp" ||
        lower === "thumbnail.png" ||
        lower.endsWith(".iso")
      ) {
        continue;
      }
      const f: File = await item.fileHandle.getFile();
      if ((lower.endsWith(".img") || lower.endsWith(".vhd")) && f.size > 4 * 1024 * 1024) {
        continue;
      }
      if (f.lastModified > snapMtime + 2000) {
        newerFiles.push(item.relPath);
      }
    }
    return { isStale: newerFiles.length > 0, newerFiles };
  } catch {
    return { isStale: false, newerFiles: [] };
  }
}

export async function saveBrowserOsSnapshot(
  osFileName: string,
  stateBuffer: ArrayBuffer,
): Promise<void> {
  if (!activeOsDirHandle) throw new Error("_os 폴더 쓰기 권한이 없습니다.");
  const statesDir = await activeOsDirHandle.getDirectoryHandle(".states", { create: true });
  const fh = await statesDir.getFileHandle(`${osFileName}.v86state`, { create: true });
  const writable = await fh.createWritable();
  await writable.write(stateBuffer);
  await writable.close();
}

export async function loadBrowserOsSnapshot(osFileName: string): Promise<ArrayBuffer> {
  if (!activeOsDirHandle) throw new Error("_os 폴더 핸들을 찾을 수 없습니다.");
  const statesDir = await activeOsDirHandle.getDirectoryHandle(".states", { create: false });
  const fh = await statesDir.getFileHandle(`${osFileName}.v86state`, { create: false });
  const f: File = await fh.getFile();
  return f.arrayBuffer();
}
