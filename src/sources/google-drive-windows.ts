/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  CdAudioTrackInfo,
  OsImageConfig,
  WindowsGameConfig,
  formatBytes,
} from "../config/catalog";
import { VirtualFileEntry } from "../fs/fat16-image";
import { md5Hex } from "../utils/md5";
import {
  DRIVE_FOLDER_MIME,
  DriveFileMeta,
  DriveTreeEntry,
  copyDriveFile,
  createDriveFolder,
  deleteDriveFile,
  downloadDriveFileBytes,
  downloadDriveFileRange,
  ensureDriveFolderPath,
  findDriveFolderByName,
  findOrCreateDriveFolder,
  listAllAccessibleDriveFiles,
  listDriveChildren,
  listDriveFolderTreeRecursive,
  updateDriveFileBytes,
  uploadNewDriveFile,
} from "./google-drive/api";
import {
  GoogleAuthSession,
  GoogleUserProfile,
  ensureValidAccessToken,
  getGoogleUserProfile,
  signInWithGoogle,
  signOutGoogle,
} from "./google-drive/auth";
import {
  deleteCachedDriveFile,
  getCachedDriveChunk,
  getCachedDriveFile,
  getCachedDriveScopeFiles,
  putCachedDriveChunk,
  putCachedDriveFile,
} from "./google-drive/cache";

export const GOOGLE_DRIVE_ROOT_FOLDER_NAME = "Web-Windows";
export const DRIVE_ASYNC_DISK_CHUNK_SIZE = 512 * 1024; // 512 KiB fixed chunks for fast v86 Range streaming

const DRIVE_CATALOG_STORAGE_KEY = "web-windows-gdrive-catalog";
const ALLOWED_HIDDEN_UPLOAD_DIRS = new Set([".state", ".states", ".cdaudio"]);
const COVER_CANDIDATES = [
  "cover.png",
  "cover.jpg",
  "cover.jpeg",
  "cover.webp",
  "thumbnail.png",
];
const OS_IMAGE_EXTS = [".img", ".vhd", ".raw", ".bin", ".iso", ".flp", ".ima"];
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac"]);
const HELPER_BINARIES = new Set([
  "UNINST.EXE",
  "UNINSTALL.EXE",
  "UNINS000.EXE",
  "SETUP.EXE",
  "INSTALL.EXE",
  "DXSETUP.EXE",
  "AUTORUN.EXE",
]);

export interface CachedGoogleDriveWindowsSession {
  rootFolderId: string;
  rootFolderName: string;
  displayDir: string;
  user: GoogleUserProfile | null;
  osImages: OsImageConfig[];
  games: WindowsGameConfig[];
  scannedAt: number;
}

export interface DriveUploadProgress {
  uploaded: number;
  skipped: number;
  total: number;
  currentFile: string;
}

interface PersistedDriveWindowsCatalog {
  rootFolderId: string;
  rootFolderName: string;
  displayDir: string;
  userEmail?: string;
  scannedAt?: number;
  osImages: OsImageConfig[];
  games: Array<Omit<WindowsGameConfig, "coverImage">>;
}

let cachedDriveSession: CachedGoogleDriveWindowsSession | null = null;
const gameFolderIdMap = new Map<string, string>();
let osFolderId: string | null = null;
const driveBlobUrlCache = new Map<string, string>();

// Prototype-hooked v86 AsyncXHRBuffer (wa) dispatcher for authenticated Google Drive Range streaming
type DriveRangeReader = (
  buf: any,
  offset: number,
  len: number,
  cb: (data: Uint8Array) => void,
  opts?: { signal?: AbortSignal },
) => void;
const driveDiskBufferHandlers = new WeakMap<object, DriveRangeReader>();
const patchedDiskProtos = new WeakSet<object>();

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

function pickDefaultEntry(executables: string[]): string | undefined {
  if (executables.length === 0) return undefined;
  const rootExecs = executables.filter((e) => !e.includes("/"));
  const pool = rootExecs.length > 0 ? rootExecs : executables;
  const nonHelper = pool.filter((e) => !HELPER_BINARIES.has(getBaseName(e).toUpperCase()));
  const candidates = nonHelper.length > 0 ? nonHelper : pool;
  return candidates.find((e) => e.toUpperCase().endsWith(".EXE")) || candidates[0];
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

function guessMimeType(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".txt") || lower.endsWith(".bat")) return "text/plain";
  return "application/octet-stream";
}

function isCacheFresh(
  cached: { fileId: string; md5Checksum?: string; modifiedTime?: string } | null | undefined,
  remote: { id: string; md5Checksum?: string; modifiedTime?: string },
): boolean {
  if (!cached) return false;
  if (cached.fileId !== remote.id) return false;
  if (remote.md5Checksum && cached.md5Checksum) {
    return cached.md5Checksum === remote.md5Checksum;
  }
  if (remote.modifiedTime && cached.modifiedTime) {
    return cached.modifiedTime === remote.modifiedTime;
  }
  return false;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIdx < items.length) {
        const current = nextIdx;
        nextIdx += 1;
        await worker(items[current], current);
      }
    }),
  );
}

function persistDriveCatalog(session: CachedGoogleDriveWindowsSession | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!session) {
      window.localStorage.removeItem(DRIVE_CATALOG_STORAGE_KEY);
      return;
    }
    const payload: PersistedDriveWindowsCatalog = {
      rootFolderId: session.rootFolderId,
      rootFolderName: session.rootFolderName,
      displayDir: session.displayDir,
      userEmail: session.user?.email,
      scannedAt: session.scannedAt,
      osImages: session.osImages,
      games: session.games.map(({ coverImage: _c, ...rest }) => rest),
    };
    window.localStorage.setItem(DRIVE_CATALOG_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

export async function loadPersistedGoogleDriveWindowsCatalog(): Promise<CachedGoogleDriveWindowsSession | null> {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRIVE_CATALOG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedDriveWindowsCatalog;
    if (!parsed || !Array.isArray(parsed.games) || !Array.isArray(parsed.osImages)) return null;

    const currentUser = getGoogleUserProfile();
    if (parsed.userEmail && currentUser?.email && parsed.userEmail !== currentUser.email) {
      return null;
    }

    const hydratedGames: WindowsGameConfig[] = [];
    for (const item of parsed.games) {
      let coverImage: string | undefined;
      for (const candidate of COVER_CANDIDATES) {
        const cachedCover = await getCachedDriveFile(`game:${item.id}`, candidate);
        if (cachedCover) {
          const blob = new Blob([cachedCover.bytes as unknown as BlobPart], {
            type: guessMimeType(candidate),
          });
          coverImage = URL.createObjectURL(blob);
          break;
        }
      }
      if (item.driveFolderId) {
        gameFolderIdMap.set(item.id, item.driveFolderId);
      }
      hydratedGames.push({ ...item, coverImage });
    }

    const session: CachedGoogleDriveWindowsSession = {
      rootFolderId: parsed.rootFolderId,
      rootFolderName: parsed.rootFolderName,
      displayDir: parsed.displayDir,
      user: currentUser,
      osImages: parsed.osImages,
      games: hydratedGames,
      scannedAt: parsed.scannedAt ?? Date.now(),
    };
    cachedDriveSession = session;
    return session;
  } catch {
    return null;
  }
}

export function getCachedGoogleDriveWindowsSession(): CachedGoogleDriveWindowsSession | null {
  return cachedDriveSession;
}

export function clearCachedGoogleDriveWindowsSession(): void {
  cachedDriveSession = null;
  gameFolderIdMap.clear();
  osFolderId = null;
}

export async function connectGoogleDriveAccount(options?: {
  prompt?: "" | "consent" | "select_account";
}): Promise<GoogleAuthSession> {
  return signInWithGoogle(options);
}

export async function disconnectGoogleDriveAccount(): Promise<void> {
  clearCachedGoogleDriveWindowsSession();
  persistDriveCatalog(null);
  await signOutGoogle();
}

async function fetchSmallDriveFileCached(
  scopeId: string,
  relPath: string,
  file: DriveFileMeta,
): Promise<Uint8Array> {
  const cached = await getCachedDriveFile(scopeId, relPath);
  if (isCacheFresh(cached, file) && cached) {
    return cached.bytes;
  }
  const bytes = await downloadDriveFileBytes(file.id);
  await putCachedDriveFile({
    scopeId,
    relPath,
    fileId: file.id,
    md5Checksum: file.md5Checksum,
    modifiedTime: file.modifiedTime,
    size: bytes.byteLength,
    bytes,
  });
  return bytes;
}

function collectTreeFromIndex(
  folderId: string,
  childrenByParentId: Map<string, DriveFileMeta[]>,
  prefix = "",
): DriveTreeEntry[] {
  const children = childrenByParentId.get(folderId) || [];
  const results: DriveTreeEntry[] = [];
  for (const child of children) {
    if (child.name.startsWith(".")) continue;
    const relPath = prefix ? `${prefix}/${child.name}` : child.name;
    if (child.mimeType === DRIVE_FOLDER_MIME) {
      results.push(...collectTreeFromIndex(child.id, childrenByParentId, relPath));
    } else {
      results.push({ relPath, file: child });
    }
  }
  return results;
}

/**
 * Bulk-scan the user's `Google Drive/Web-Windows/` folder in 1~2 API calls.
 * Discovers `_os/` (plus `.states/`), game folders (plus `.state/` and `.cdaudio/`), and standalone `.iso` files.
 */
export async function scanGoogleDriveWindows(): Promise<CachedGoogleDriveWindowsSession> {
  const allFiles = await listAllAccessibleDriveFiles();

  let rootFolder =
    allFiles.find(
      (f) => f.mimeType === DRIVE_FOLDER_MIME && f.name === GOOGLE_DRIVE_ROOT_FOLDER_NAME,
    ) ?? null;

  if (!rootFolder) {
    rootFolder = await createDriveFolder(GOOGLE_DRIVE_ROOT_FOLDER_NAME, "root");
  }

  const childrenByParentId = new Map<string, DriveFileMeta[]>();
  for (const file of allFiles) {
    for (const parentId of file.parents || []) {
      let list = childrenByParentId.get(parentId);
      if (!list) {
        list = [];
        childrenByParentId.set(parentId, list);
      }
      list.push(file);
    }
  }

  gameFolderIdMap.clear();
  osFolderId = null;

  const topChildren = childrenByParentId.get(rootFolder.id) || [];

  // 1. Scan _os/ (or os/) for Windows disk images and .states/*.v86state
  const osImages: OsImageConfig[] = [];
  const osDir = topChildren.find(
    (c) => c.mimeType === DRIVE_FOLDER_MIME && (c.name === "_os" || c.name === "os"),
  );
  if (osDir) {
    osFolderId = osDir.id;
    const osEntries = childrenByParentId.get(osDir.id) || [];
    const statesDir = osEntries.find(
      (c) => c.mimeType === DRIVE_FOLDER_MIME && c.name === ".states",
    );
    const stateFilesByName = new Map<string, DriveFileMeta>();
    if (statesDir) {
      for (const sf of childrenByParentId.get(statesDir.id) || []) {
        if (sf.mimeType !== DRIVE_FOLDER_MIME) {
          stateFilesByName.set(sf.name.toLowerCase(), sf);
        }
      }
    }

    for (const entry of osEntries) {
      if (entry.mimeType === DRIVE_FOLDER_MIME || entry.name.startsWith(".")) continue;
      if (!OS_IMAGE_EXTS.includes(getExt(entry.name))) continue;
      if (entry.name.toLowerCase() === "games.img") continue;

      const size = Number(entry.size) || 0;
      const kind = inferOsKind(entry.name, size);
      const { name, ramMb } = inferOsLabelAndRam(entry.name);
      const snapFile = stateFilesByName.get(`${entry.name}.v86state`.toLowerCase());

      osImages.push({
        id: entry.name,
        name,
        fileName: entry.name,
        size,
        kind,
        recommendedRamMb: ramMb,
        localPath: `Google Drive/${rootFolder.name}/${osDir.name}/${entry.name}`,
        hasSnapshot: Boolean(snapFile),
        snapshotSize: snapFile ? Number(snapFile.size) || undefined : undefined,
        sourceType: "google-drive",
        driveFileId: entry.id,
        driveMd5: entry.md5Checksum,
        driveModifiedTime: entry.modifiedTime,
        snapshotDriveFileId: snapFile?.id,
        snapshotMd5: snapFile?.md5Checksum,
        snapshotModifiedTime: snapFile?.modifiedTime,
      });
    }

    const kindOrder: Record<OsImageConfig["kind"], number> = { hda: 0, cdrom: 1, fda: 2 };
    osImages.sort((a, b) => {
      const kd = kindOrder[a.kind] - kindOrder[b.kind];
      if (kd !== 0) return kd;
      return a.name.localeCompare(b.name, "ko");
    });
  }

  // 2. Scan game folders
  const gameFolders = topChildren.filter(
    (c) =>
      c.mimeType === DRIVE_FOLDER_MIME &&
      !c.name.startsWith(".") &&
      c.name !== "_os" &&
      c.name !== "os",
  );

  const builtGames: Array<WindowsGameConfig & { _order: number }> = [];

  await runWithConcurrency(gameFolders, 6, async (folder) => {
    const id = folder.name;
    const directChildren = childrenByParentId.get(folder.id) || [];
    const allEntries = collectTreeFromIndex(folder.id, childrenByParentId);
    if (allEntries.length === 0) return;

    let customMeta: Record<string, any> = {};
    const metaEntry = allEntries.find((e) => e.relPath.toLowerCase() === "game.json");
    if (metaEntry) {
      try {
        const bytes = await fetchSmallDriveFileCached(`game:${id}`, "game.json", metaEntry.file);
        customMeta = JSON.parse(new TextDecoder("utf-8").decode(bytes));
      } catch {
        // Ignore malformed game.json
      }
    }

    let coverImage: string | undefined;
    for (const candidate of COVER_CANDIDATES) {
      const found = allEntries.find((e) => e.relPath.toLowerCase() === candidate);
      if (found) {
        try {
          const bytes = await fetchSmallDriveFileCached(`game:${id}`, candidate, found.file);
          const blob = new Blob([bytes as unknown as BlobPart], { type: guessMimeType(candidate) });
          coverImage = URL.createObjectURL(blob);
          break;
        } catch {
          // Ignore unreadable cover
        }
      }
    }

    const contentEntries = allEntries.filter((e) => {
      const lower = e.relPath.toLowerCase();
      return lower !== "game.json" && !COVER_CANDIDATES.includes(lower);
    });
    if (contentEntries.length === 0) return;

    let cdromEntry: DriveTreeEntry | undefined;
    let diskEntry: DriveTreeEntry | undefined;
    let totalSize = 0;
    let folderFilesSize = 0;
    let hasFolderFiles = false;
    const executables: string[] = [];

    for (const item of contentEntries) {
      const fsize = Number(item.file.size) || 0;
      totalSize += fsize;
      const ext = getExt(item.relPath);
      if (ext === ".iso") {
        if (
          !cdromEntry ||
          (customMeta.cdrom && item.relPath.toLowerCase() === String(customMeta.cdrom).toLowerCase())
        ) {
          cdromEntry = item;
        }
        continue;
      }
      if ((ext === ".img" || ext === ".vhd") && fsize > 4 * 1024 * 1024) {
        if (!diskEntry) diskEntry = item;
        continue;
      }
      hasFolderFiles = true;
      folderFilesSize += fsize;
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

    // Check .state/quick.v86state
    const stateDir = directChildren.find(
      (c) => c.mimeType === DRIVE_FOLDER_MIME && c.name === ".state",
    );
    const snapFile = stateDir
      ? (childrenByParentId.get(stateDir.id) || []).find(
          (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === "quick.v86state",
        )
      : undefined;

    // Check .cdaudio/tracks.json & MP3 tracks
    let cdAudioTracks: CdAudioTrackInfo[] | undefined;
    let cdAudioVolumeLabel: string | undefined;
    const cdAudioDir = directChildren.find(
      (c) => c.mimeType === DRIVE_FOLDER_MIME && c.name === ".cdaudio",
    );
    if (cdAudioDir) {
      const cdFiles = (childrenByParentId.get(cdAudioDir.id) || []).filter(
        (f) => f.mimeType !== DRIVE_FOLDER_MIME && !f.name.startsWith("."),
      );
      const byName = new Map<string, DriveFileMeta>();
      for (const f of cdFiles) byName.set(f.name.toLowerCase(), f);

      const tracksJsonFile = byName.get("tracks.json");
      let manifest:
        | { volumeLabel?: string; tracks?: Array<{ track: number; file: string; durationSec?: number }> }
        | undefined;
      if (tracksJsonFile) {
        try {
          const bytes = await fetchSmallDriveFileCached(
            `game:${id}`,
            ".cdaudio/tracks.json",
            tracksJsonFile,
          );
          manifest = JSON.parse(new TextDecoder("utf-8").decode(bytes));
        } catch {
          // Ignore malformed tracks.json
        }
      }

      if (manifest?.tracks?.length) {
        const list: CdAudioTrackInfo[] = [];
        for (const t of manifest.tracks) {
          const df = byName.get(t.file.toLowerCase());
          if (!df) continue;
          list.push({
            track: Number(t.track),
            fileName: df.name,
            url: `gdrive://${df.id}`,
            durationSec: typeof t.durationSec === "number" && t.durationSec > 0 ? t.durationSec : 180,
            driveFileId: df.id,
            driveMd5: df.md5Checksum,
            driveModifiedTime: df.modifiedTime,
          });
        }
        list.sort((a, b) => a.track - b.track);
        if (list.length > 0) {
          cdAudioTracks = list;
          cdAudioVolumeLabel = manifest.volumeLabel;
        }
      } else {
        const audioOnly = cdFiles
          .filter((f) => AUDIO_EXTS.has(getExt(f.name)))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
        if (audioOnly.length > 0) {
          cdAudioVolumeLabel = manifest?.volumeLabel;
          cdAudioTracks = audioOnly.map((df, idx) => ({
            track: idx + 2,
            fileName: df.name,
            url: `gdrive://${df.id}`,
            durationSec: 180,
            driveFileId: df.id,
            driveMd5: df.md5Checksum,
            driveModifiedTime: df.modifiedTime,
          }));
        }
      }
    }

    gameFolderIdMap.set(id, folder.id);
    builtGames.push({
      id,
      title: customMeta.title || id,
      originalTitle: customMeta.originalTitle,
      version: customMeta.version,
      releaseYear: customMeta.releaseYear,
      developer: customMeta.developer,
      genre: customMeta.genre || (cdromEntry ? "Windows CD-ROM 게임" : "Windows 게임"),
      description:
        customMeta.description || `Google Drive (${rootFolder!.name}/${id}) Windows 게임`,
      entry,
      executables: orderedExecs,
      cdromFile: cdromEntry?.relPath,
      cdromSize: cdromEntry ? Number(cdromEntry.file.size) || undefined : undefined,
      cdromDriveFileId: cdromEntry?.file.id,
      cdromDriveMd5: cdromEntry?.file.md5Checksum,
      cdromDriveModifiedTime: cdromEntry?.file.modifiedTime,
      cdAudioTracks,
      cdAudioVolumeLabel,
      standaloneDiskFile: isStandalone ? diskEntry?.relPath : undefined,
      standaloneDiskSize: isStandalone && diskEntry ? Number(diskEntry.file.size) || undefined : undefined,
      standaloneDiskDriveFileId: isStandalone ? diskEntry?.file.id : undefined,
      standaloneDiskDriveMd5: isStandalone ? diskEntry?.file.md5Checksum : undefined,
      standaloneDiskDriveModifiedTime: isStandalone ? diskEntry?.file.modifiedTime : undefined,
      hasFolderFiles,
      folderFilesSize,
      osImage: customMeta.osImage,
      ramMb: customMeta.ramMb,
      vgaRamMb: customMeta.vgaRamMb,
      bpp: customMeta.bpp,
      resolution: customMeta.resolution,
      bootMode: isStandalone ? "standalone-hda" : "os-plus-hdb",
      coverImage,
      badge: customMeta.badge || "☁️ Google Drive",
      category: customMeta.category,
      sourceType: "google-drive",
      localPath: `Google Drive/${rootFolder!.name}/${id}`,
      totalSize,
      hasSnapshot: Boolean(snapFile),
      snapshotSize: snapFile ? Number(snapFile.size) || undefined : undefined,
      snapshotDriveFileId: snapFile?.id,
      snapshotMd5: snapFile?.md5Checksum,
      snapshotModifiedTime: snapFile?.modifiedTime,
      driveFolderId: folder.id,
      order: customMeta.order,
      _order: customMeta.order ?? 999,
    });
  });

  builtGames.sort((a, b) => {
    if (a._order !== b._order) return a._order - b._order;
    return a.title.localeCompare(b.title, "ko");
  });

  const cleanGames = builtGames.map(({ _order, ...rest }) => rest);
  const session: CachedGoogleDriveWindowsSession = {
    rootFolderId: rootFolder.id,
    rootFolderName: rootFolder.name,
    displayDir: `Google Drive/${rootFolder.name}`,
    user: getGoogleUserProfile(),
    osImages,
    games: cleanGames,
    scannedAt: Date.now(),
  };

  cachedDriveSession = session;
  persistDriveCatalog(session);
  return session;
}

// ---------------------------------------------------------------------------
// v86 Async HTTP Range Disk Streaming directly from Google Drive + IDB cache
// ---------------------------------------------------------------------------

export interface DriveDiskStreamMeta {
  versionTag: string;
  size: number;
  chunkSize?: number;
}

export interface DriveDiskStreamActivity {
  activeRequests: number;
  totalBytesDownloaded: number;
}

interface ActiveDriveXhrBridge {
  disks: Map<string, DriveDiskStreamMeta>;
  inFlightChunks: Map<string, Promise<Uint8Array>>;
  totalBytesDownloaded: number;
  activeRequests: number;
  onActivity?: (activity: DriveDiskStreamActivity) => void;
}

interface VirtualDriveXhrState {
  fileId: string;
  rangeStart: number;
  rangeEnd: number;
  hasRange: boolean;
  abortController: AbortController;
  readyState: number;
  status: number;
  response: ArrayBuffer | null;
}

let currentDriveXhrBridge: ActiveDriveXhrBridge | null = null;
let xhrBridgePatched = false;
const virtualDriveXhrMap = new WeakMap<XMLHttpRequest, VirtualDriveXhrState>();

function ensureDriveXhrBridgePatched(): void {
  if (xhrBridgePatched || typeof window === "undefined" || typeof XMLHttpRequest === "undefined") {
    return;
  }
  xhrBridgePatched = true;

  const proto = XMLHttpRequest.prototype;
  const origOpen = proto.open;
  const origSetRequestHeader = proto.setRequestHeader;
  const origSend = proto.send;
  const origAbort = proto.abort;

  proto.open = function patchedDriveOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    asyncFlag?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr.startsWith("gdrive-disk://")) {
      const fileId = urlStr.slice("gdrive-disk://".length);
      const state: VirtualDriveXhrState = {
        fileId,
        rangeStart: 0,
        rangeEnd: -1,
        hasRange: false,
        abortController: new AbortController(),
        readyState: 1,
        status: 0,
        response: null,
      };
      virtualDriveXhrMap.set(this, state);
      Object.defineProperties(this, {
        readyState: { get: () => state.readyState, configurable: true },
        status: { get: () => state.status, configurable: true },
        response: { get: () => state.response, configurable: true },
        getResponseHeader: {
          value: () => null,
          configurable: true,
        },
      });
      return;
    }
    return origOpen.call(this, method, url as string, asyncFlag ?? true, username, password);
  };

  proto.setRequestHeader = function patchedDriveSetHeader(
    this: XMLHttpRequest,
    name: string,
    value: string,
  ) {
    const state = virtualDriveXhrMap.get(this);
    if (state) {
      if (name.toLowerCase() === "range") {
        const match = /^bytes=(\d+)-(\d+)$/i.exec(value.trim());
        if (match) {
          state.rangeStart = Number(match[1]);
          state.rangeEnd = Number(match[2]);
          state.hasRange = true;
        }
      }
      return;
    }
    return origSetRequestHeader.call(this, name, value);
  };

  proto.abort = function patchedDriveAbort(this: XMLHttpRequest) {
    const state = virtualDriveXhrMap.get(this);
    if (state) {
      state.abortController.abort();
      return;
    }
    return origAbort.call(this);
  };

  proto.send = function patchedDriveSend(
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ) {
    const state = virtualDriveXhrMap.get(this);
    if (!state) {
      return origSend.call(this, body);
    }

    const bridge = currentDriveXhrBridge;
    const meta = bridge?.disks.get(state.fileId);
    if (!bridge || !meta) {
      state.readyState = 4;
      state.status = 404;
      this.onerror?.(new ProgressEvent("error") as any);
      return;
    }

    const totalSize = meta.size;
    const chunkSize = meta.chunkSize || DRIVE_ASYNC_DISK_CHUNK_SIZE;
    const reqStart = state.hasRange ? Math.max(0, state.rangeStart) : 0;
    const reqEndInclusive = state.hasRange
      ? Math.min(totalSize - 1, state.rangeEnd)
      : totalSize - 1;
    const reqLen = Math.max(0, reqEndInclusive - reqStart + 1);

    const fetchChunk = (
      chunkStart: number,
      signal?: AbortSignal,
      isPrefetch = false,
    ): Promise<Uint8Array> => {
      const actualLen = Math.min(chunkSize, Math.max(0, totalSize - chunkStart));
      if (actualLen <= 0) return Promise.resolve(new Uint8Array(0));
      const inflightKey = `${state.fileId}:${chunkStart}`;
      const existing = bridge.inFlightChunks.get(inflightKey);
      if (existing) return existing;

      const promise = (async () => {
        const cached = await getCachedDriveChunk(state.fileId, meta.versionTag, chunkStart);
        if (cached && cached.byteLength === actualLen) {
          return cached;
        }
        bridge.activeRequests += 1;
        bridge.onActivity?.({
          activeRequests: bridge.activeRequests,
          totalBytesDownloaded: bridge.totalBytesDownloaded,
        });
        try {
          const fetched = await downloadDriveFileRange(
            state.fileId,
            chunkStart,
            actualLen,
            signal,
          );
          bridge.totalBytesDownloaded += fetched.byteLength;
          void putCachedDriveChunk(state.fileId, meta.versionTag, chunkStart, fetched);
          return fetched;
        } finally {
          bridge.activeRequests = Math.max(0, bridge.activeRequests - 1);
          bridge.onActivity?.({
            activeRequests: bridge.activeRequests,
            totalBytesDownloaded: bridge.totalBytesDownloaded,
          });
        }
      })()
        .catch((err) => {
          if (isPrefetch) return new Uint8Array(0);
          throw err;
        })
        .finally(() => {
          bridge.inFlightChunks.delete(inflightKey);
        });

      bridge.inFlightChunks.set(inflightKey, promise);
      return promise;
    };

    const firstChunkStart = reqStart - (reqStart % chunkSize);
    const lastByteExclusive = reqStart + reqLen;
    const chunkStarts: number[] = [];
    for (let pos = firstChunkStart; pos < lastByteExclusive; pos += chunkSize) {
      chunkStarts.push(pos);
    }

    Promise.all(chunkStarts.map((cs) => fetchChunk(cs, state.abortController.signal)))
      .then((chunks) => {
        if (state.abortController.signal.aborted) return;

        // Speculative 1-chunk read-ahead so sequential Windows 98 boot reads overlap network & CPU
        const lastChunkStart = chunkStarts[chunkStarts.length - 1];
        if (lastChunkStart !== undefined && lastChunkStart + chunkSize < totalSize) {
          void fetchChunk(lastChunkStart + chunkSize, undefined, true);
        }

        const mergedLen = chunks.reduce((s, c) => s + c.byteLength, 0);
        const merged = new Uint8Array(mergedLen);
        let cursor = 0;
        for (const c of chunks) {
          merged.set(c, cursor);
          cursor += c.byteLength;
        }
        const relStart = reqStart - firstChunkStart;
        const exactSlice = merged.slice(relStart, relStart + reqLen);

        state.readyState = 4;
        state.status = state.hasRange ? 206 : 200;
        state.response = exactSlice.buffer;
        this.onreadystatechange?.(new Event("readystatechange") as any);
        this.onload?.(new ProgressEvent("load") as any);
      })
      .catch((err) => {
        if (state.abortController.signal.aborted) return;
        console.error("[DriveAsyncDisk] Range read failed:", err);
        // Deliver zeros instead of looping forever if a transient read fails
        state.readyState = 4;
        state.status = state.hasRange ? 206 : 200;
        state.response = new ArrayBuffer(reqLen);
        this.onreadystatechange?.(new Event("readystatechange") as any);
        this.onload?.(new ProgressEvent("load") as any);
      });
  };
}

/**
 * Install the Google Drive HTTP Range XHR bridge BEFORE instantiating `new V86(options)` so that
 * v86's pre-init `hda.get_and_cache(0, 512)` (used on cold/fresh-save boots) succeeds immediately.
 */
export function installDriveDiskXhrBridge(
  disks: Map<string, DriveDiskStreamMeta>,
  onActivity?: (activity: DriveDiskStreamActivity) => void,
): () => void {
  ensureDriveXhrBridgePatched();
  const bridge: ActiveDriveXhrBridge = {
    disks,
    inFlightChunks: new Map(),
    totalBytesDownloaded: 0,
    activeRequests: 0,
    onActivity,
  };
  currentDriveXhrBridge = bridge;
  return () => {
    if (currentDriveXhrBridge === bridge) {
      currentDriveXhrBridge = null;
    }
  };
}

function ensureDiskPrototypeHooked(buf: any): boolean {
  const proto = Object.getPrototypeOf(buf);
  if (!proto || typeof proto.get !== "function") return false;
  if (!patchedDiskProtos.has(proto)) {
    const origGet = proto.get;
    proto.get = function dispatchedDriveDiskGet(
      this: any,
      offset: number,
      len: number,
      cb: (data: Uint8Array) => void,
      opts?: { signal?: AbortSignal },
    ) {
      const handler = driveDiskBufferHandlers.get(this);
      if (handler) {
        return handler(this, offset, len, cb, opts);
      }
      return origGet.call(this, offset, len, cb, opts);
    };
    patchedDiskProtos.add(proto);
  }
  return true;
}

/**
 * Legacy helper retained for compatibility; Range reads are now served automatically by
 * `installDriveDiskXhrBridge` before `new V86()`.
 */
export function attachDriveAsyncDiskHooks(
  emulator: any,
  versionTagsByFileId: Map<string, string>,
): () => void {
  if (currentDriveXhrBridge) {
    return () => {};
  }
  const hookedBuffers: object[] = [];
  const ide = emulator?.v86?.cpu?.devices?.ide;
  const candidates = [
    ide?.primary?.master?.buffer,
    ide?.primary?.slave?.buffer,
    ide?.secondary?.master?.buffer,
    emulator?.v86?.cpu?.devices?.cdrom?.buffer,
  ];

  const inFlightChunks = new Map<string, Promise<Uint8Array>>();

  for (const buf of candidates) {
    if (!buf || typeof buf.filename !== "string" || !buf.filename.startsWith("gdrive-disk://")) {
      continue;
    }
    if (!ensureDiskPrototypeHooked(buf)) continue;

    const fileId = buf.filename.slice("gdrive-disk://".length);
    const versionTag = versionTagsByFileId.get(fileId) || "v1";
    const totalByteLength: number = buf.byteLength || 0;
    const chunkSize: number = buf.fixed_chunk_size || DRIVE_ASYNC_DISK_CHUNK_SIZE;

    const fetchChunk = (chunkStart: number, signal?: AbortSignal): Promise<Uint8Array> => {
      const actualLen = Math.min(chunkSize, Math.max(0, totalByteLength - chunkStart));
      const inflightKey = `${fileId}:${chunkStart}`;
      const existing = inFlightChunks.get(inflightKey);
      if (existing) return existing;

      const promise = (async () => {
        const cached = await getCachedDriveChunk(fileId, versionTag, chunkStart);
        if (cached && cached.byteLength === actualLen) {
          return cached;
        }
        const fetched = await downloadDriveFileRange(fileId, chunkStart, actualLen, signal);
        void putCachedDriveChunk(fileId, versionTag, chunkStart, fetched);
        return fetched;
      })().finally(() => {
        inFlightChunks.delete(inflightKey);
      });

      inFlightChunks.set(inflightKey, promise);
      return promise;
    };

    driveDiskBufferHandlers.set(buf, (targetBuf, offset, len, cb, opts) => {
      const fromMem = targetBuf.get_from_cache(offset, len);
      if (fromMem) {
        cb(fromMem);
        return;
      }

      const firstChunkStart = offset - (offset % chunkSize);
      const lastByteExclusive = offset + len;
      const chunkStarts: number[] = [];
      for (let pos = firstChunkStart; pos < lastByteExclusive; pos += chunkSize) {
        chunkStarts.push(pos);
      }

      Promise.all(chunkStarts.map((cs) => fetchChunk(cs, opts?.signal)))
        .then((chunks) => {
          const mergedLen = chunks.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(mergedLen);
          let cursor = 0;
          for (const c of chunks) {
            merged.set(c, cursor);
            cursor += c.byteLength;
          }
          targetBuf.handle_read(firstChunkStart, mergedLen, merged);
          const relStart = offset - firstChunkStart;
          cb(merged.subarray(relStart, relStart + len));
        })
        .catch((err) => {
          console.error("[DriveAsyncDisk] Range read failed:", err);
          cb(new Uint8Array(len));
        });
    });

    hookedBuffers.push(buf);
  }

  return () => {
    for (const buf of hookedBuffers) {
      driveDiskBufferHandlers.delete(buf);
    }
  };
}

// ---------------------------------------------------------------------------
// Runtime Pull/Push for Game Folder Files, Snapshots, Cover, and CD-Audio
// ---------------------------------------------------------------------------

async function resolveDriveGameFolderId(game: WindowsGameConfig): Promise<string> {
  const direct = game.driveFolderId || gameFolderIdMap.get(game.id);
  if (direct) return direct;
  const root = await findOrCreateDriveFolder(GOOGLE_DRIVE_ROOT_FOLDER_NAME, "root");
  const folder = await findOrCreateDriveFolder(game.id, root.id);
  gameFolderIdMap.set(game.id, folder.id);
  return folder.id;
}

export async function readDriveGameFolderFiles(
  game: WindowsGameConfig,
  onProgress?: (loaded: number, total: number, currentFile?: string) => void,
): Promise<VirtualFileEntry[]> {
  await ensureValidAccessToken(15 * 60_000);
  const folderId = await resolveDriveGameFolderId(game);
  const scopeId = `game:${game.id}`;

  const [remoteTree, localCache] = await Promise.all([
    listDriveFolderTreeRecursive(folderId),
    getCachedDriveScopeFiles(scopeId),
  ]);

  const writableEntries = remoteTree.filter((e) => {
    const lower = e.relPath.toLowerCase();
    if (lower === "game.json" || COVER_CANDIDATES.includes(lower)) return false;
    const ext = getExt(lower);
    if (ext === ".iso") return false;
    if ((ext === ".img" || ext === ".vhd") && (Number(e.file.size) || 0) > 4 * 1024 * 1024) {
      return false;
    }
    return true;
  });

  const toDownload: DriveTreeEntry[] = [];
  const ready = new Map<string, Uint8Array>();

  for (const item of writableEntries) {
    const cached = localCache.get(item.relPath);
    if (isCacheFresh(cached, item.file) && cached) {
      ready.set(item.relPath, cached.bytes);
    } else {
      toDownload.push(item);
    }
  }

  if (toDownload.length > 0) {
    let done = 0;
    const total = toDownload.length;
    onProgress?.(0, total);
    await runWithConcurrency(toDownload, 6, async (item) => {
      const bytes = await downloadDriveFileBytes(item.file.id);
      ready.set(item.relPath, bytes);
      await putCachedDriveFile({
        scopeId,
        relPath: item.relPath,
        fileId: item.file.id,
        md5Checksum: item.file.md5Checksum,
        modifiedTime: item.file.modifiedTime,
        size: bytes.byteLength,
        bytes,
      });
      done += 1;
      onProgress?.(done, total, item.relPath);
    });
  }

  return writableEntries
    .filter((item) => ready.has(item.relPath))
    .map((item) => ({
      relPath: item.relPath,
      data: ready.get(item.relPath)!,
      mtimeMs: item.file.modifiedTime ? Date.parse(item.file.modifiedTime) : undefined,
    }));
}

interface DriveSyncMeta {
  lastSaveSyncAt?: number;
  lastSnapshotAt?: number;
  files?: string[];
}

const DRIVE_SYNC_META_NAME = "sync-meta.json";

async function writeDriveSyncMeta(folderId: string, patch: DriveSyncMeta): Promise<void> {
  try {
    const stateDir = await findOrCreateDriveFolder(".state", folderId);
    const children = await listDriveChildren(stateDir.id);
    const existing = children.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === DRIVE_SYNC_META_NAME,
    );
    let merged: DriveSyncMeta = { ...patch };
    if (existing && patch.lastSaveSyncAt && !patch.lastSnapshotAt) {
      try {
        const prevBytes = await downloadDriveFileBytes(existing.id);
        const prev = JSON.parse(new TextDecoder("utf-8").decode(prevBytes)) as DriveSyncMeta;
        const combinedFiles = Array.from(new Set([...(prev.files || []), ...(patch.files || [])])).slice(-12);
        merged = {
          lastSnapshotAt: prev.lastSnapshotAt,
          lastSaveSyncAt: patch.lastSaveSyncAt,
          files: combinedFiles,
        };
      } catch {
        // overwrite malformed meta
      }
    }
    const payload = new TextEncoder().encode(JSON.stringify(merged));
    if (existing) {
      await updateDriveFileBytes(existing.id, payload, "application/json");
    } else {
      await uploadNewDriveFile(stateDir.id, DRIVE_SYNC_META_NAME, payload, "application/json");
    }
  } catch (err) {
    console.warn("[Drive] Failed to update sync-meta.json:", err);
  }
}

export async function writeDriveGameFile(
  game: WindowsGameConfig,
  relPath: string,
  bytes: Uint8Array,
): Promise<{ ok: boolean; relPath: string }> {
  const folderId = await resolveDriveGameFolderId(game);
  const cleanRel = relPath.replace(/^\/+/, "");
  const parts = cleanRel.split("/").filter(Boolean);
  const fileName = parts.pop()!;
  const scopeId = `game:${game.id}`;

  const parentId = parts.length > 0 ? await ensureDriveFolderPath(folderId, parts) : folderId;
  const siblings = await listDriveChildren(parentId);
  const existing = siblings.find(
    (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toUpperCase() === fileName.toUpperCase(),
  );

  // Back up original file once into .initial-backup/
  if (existing && fileName.toLowerCase() !== "cover.png") {
    try {
      const backupRoot = await findOrCreateDriveFolder(".initial-backup", folderId);
      const backupParent =
        parts.length > 0 ? await ensureDriveFolderPath(backupRoot.id, parts) : backupRoot.id;
      const existingBackups = await listDriveChildren(backupParent);
      if (!existingBackups.some((b) => b.name.toUpperCase() === existing.name.toUpperCase())) {
        await copyDriveFile(existing.id, backupParent, existing.name);
      }
    } catch {
      // Non-fatal backup error
    }
  }

  const mime = guessMimeType(fileName);
  const updated = existing
    ? await updateDriveFileBytes(existing.id, bytes, mime)
    : await uploadNewDriveFile(parentId, fileName, bytes, mime);

  const actualRelPath = [...parts, updated.name].join("/");
  await putCachedDriveFile({
    scopeId,
    relPath: actualRelPath,
    fileId: updated.id,
    md5Checksum: updated.md5Checksum,
    modifiedTime: updated.modifiedTime,
    size: bytes.byteLength,
    bytes,
  });

  if (fileName.toLowerCase() !== "cover.png") {
    const syncTs = updated.modifiedTime ? Date.parse(updated.modifiedTime) : Date.now();
    await writeDriveSyncMeta(folderId, {
      lastSaveSyncAt: Number.isFinite(syncTs) ? syncTs : Date.now(),
      files: [actualRelPath],
    });
  }

  return { ok: true, relPath: actualRelPath };
}

export async function resetDriveGameFiles(game: WindowsGameConfig): Promise<void> {
  const folderId = await resolveDriveGameFolderId(game);
  const backupRoot = await findDriveFolderByName(".initial-backup", folderId);
  if (backupRoot) {
    const backups = await listDriveFolderTreeRecursive(backupRoot.id);
    for (const item of backups) {
      const bytes = await downloadDriveFileBytes(item.file.id);
      await writeDriveGameFile(game, item.relPath, bytes);
    }
  }
  await deleteDriveGameSaveState(game);
}

function driveSlotFileName(slot: number): string {
  const n = Math.max(0, Math.min(9, Math.floor(slot || 0)));
  return n === 0 ? "save.v86state.gz" : `slot-${n}.v86state.gz`;
}

/**
 * Load a compact delta-gzipped live save snapshot (`.state/save.v86state.gz` for slot 0,
 * or `.state/slot-N.v86state.gz` for slots 1..4) from Google Drive.
 */
export async function loadDriveGameSaveState(
  game: WindowsGameConfig,
  onProgress?: (loaded: number, total: number) => void,
  slot = 0,
): Promise<ArrayBuffer | null> {
  try {
    await ensureValidAccessToken(15 * 60_000);
    const folderId = await resolveDriveGameFolderId(game);
    const stateDir = await findDriveFolderByName(".state", folderId);
    if (!stateDir) return null;

    const stateChildren = await listDriveChildren(stateDir.id);
    // Also refresh base quick.v86state metadata while we have .state/ children
    const baseSnap = stateChildren.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === "quick.v86state",
    );
    if (baseSnap) {
      game.hasSnapshot = true;
      game.snapshotDriveFileId = baseSnap.id;
      game.snapshotMd5 = baseSnap.md5Checksum;
      game.snapshotModifiedTime = baseSnap.modifiedTime;
      game.snapshotSize = Number(baseSnap.size) || game.snapshotSize;
    }

    const targetName = driveSlotFileName(slot);
    const saveFile = stateChildren.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === targetName,
    );
    if (!saveFile) return null;

    const scopeId = `snap:game:${game.id}`;
    const cached = await getCachedDriveFile(scopeId, targetName);
    if (cached && isCacheFresh(cached, saveFile)) {
      onProgress?.(cached.bytes.byteLength, cached.bytes.byteLength);
      return cached.bytes.slice().buffer;
    }

    const bytes = await downloadDriveFileBytes(saveFile.id, onProgress);
    await putCachedDriveFile({
      scopeId,
      relPath: targetName,
      fileId: saveFile.id,
      md5Checksum: saveFile.md5Checksum,
      modifiedTime: saveFile.modifiedTime,
      size: bytes.byteLength,
      bytes,
    });
    return bytes.buffer as ArrayBuffer;
  } catch (err) {
    console.warn("[Drive] Failed to load slot snapshot:", err);
    return null;
  }
}

export async function saveDriveGameSaveState(
  game: WindowsGameConfig,
  bytes: Uint8Array,
  onProgress?: (loaded: number, total: number) => void,
  slot = 0,
): Promise<DriveFileMeta> {
  await ensureValidAccessToken(15 * 60_000);
  const folderId = await resolveDriveGameFolderId(game);
  const stateDir = await findOrCreateDriveFolder(".state", folderId);
  const children = await listDriveChildren(stateDir.id);
  const targetName = driveSlotFileName(slot);
  const existing = children.find(
    (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === targetName,
  );
  const meta = existing
    ? await updateDriveFileBytes(existing.id, bytes, "application/gzip", onProgress)
    : await uploadNewDriveFile(
        stateDir.id,
        targetName,
        bytes,
        "application/gzip",
        onProgress,
      );

  await putCachedDriveFile({
    scopeId: `snap:game:${game.id}`,
    relPath: targetName,
    fileId: meta.id,
    md5Checksum: meta.md5Checksum,
    modifiedTime: meta.modifiedTime,
    size: bytes.byteLength,
    bytes: new Uint8Array(bytes),
  });
  return meta;
}

export async function deleteDriveGameSaveState(
  game: WindowsGameConfig,
  slot = 0,
): Promise<void> {
  try {
    const folderId = await resolveDriveGameFolderId(game);
    const stateDir = await findDriveFolderByName(".state", folderId);
    const targetName = driveSlotFileName(slot);
    if (stateDir) {
      const children = await listDriveChildren(stateDir.id);
      const existing = children.find(
        (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === targetName,
      );
      if (existing) {
        await deleteDriveFile(existing.id);
      }
    }
    await deleteCachedDriveFile(`snap:game:${game.id}`, targetName);
  } catch {
    // Non-fatal cleanup error
  }
}

export async function loadDriveGameSlotsManifest(
  game: WindowsGameConfig,
): Promise<Record<string, { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }>> {
  const out: Record<
    string,
    { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }
  > = {};
  try {
    await ensureValidAccessToken(15 * 60_000);
    const folderId = await resolveDriveGameFolderId(game);
    const stateDir = await findDriveFolderByName(".state", folderId);
    if (!stateDir) return out;
    const children = await listDriveChildren(stateDir.id);
    const manifestFile = children.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === "slots.json",
    );
    if (manifestFile) {
      try {
        const raw = await downloadDriveFileBytes(manifestFile.id);
        Object.assign(out, JSON.parse(new TextDecoder("utf-8").decode(raw)));
      } catch {
        // ignore malformed manifest
      }
    }
    for (let s = 0; s <= 4; s++) {
      const targetName = driveSlotFileName(s);
      const f = children.find(
        (c) => c.mimeType !== DRIVE_FOLDER_MIME && c.name.toLowerCase() === targetName,
      );
      if (f) {
        const size = Number(f.size) || out[String(s)]?.bytes || 0;
        const mtime = f.modifiedTime ? Date.parse(f.modifiedTime) : Date.now();
        if (!out[String(s)]) {
          out[String(s)] = { slot: s, savedAt: Number.isFinite(mtime) ? mtime : Date.now(), bytes: size };
        } else {
          out[String(s)].bytes = size;
        }
      } else {
        delete out[String(s)];
      }
    }
  } catch (err) {
    console.warn("[Drive] Failed to load slots.json:", err);
  }
  return out;
}

export async function saveDriveGameSlotsManifest(
  game: WindowsGameConfig,
  manifest: Record<string, { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }>,
): Promise<void> {
  try {
    await ensureValidAccessToken(15 * 60_000);
    const folderId = await resolveDriveGameFolderId(game);
    const stateDir = await findOrCreateDriveFolder(".state", folderId);
    const children = await listDriveChildren(stateDir.id);
    const existing = children.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === "slots.json",
    );
    const payload = new TextEncoder().encode(JSON.stringify(manifest));
    if (existing) {
      await updateDriveFileBytes(existing.id, payload, "application/json");
    } else {
      await uploadNewDriveFile(stateDir.id, "slots.json", payload, "application/json");
    }
  } catch (err) {
    console.warn("[Drive] Failed to save slots.json:", err);
  }
}

export async function checkDriveGameSnapshotFreshness(
  game: WindowsGameConfig,
): Promise<{ isStale: boolean; newerFiles: string[] }> {
  try {
    await ensureValidAccessToken(15 * 60_000);
    const folderId = await resolveDriveGameFolderId(game);
    const stateDir = await findDriveFolderByName(".state", folderId);
    if (!stateDir) {
      return { isStale: true, newerFiles: [] };
    }

    const stateChildren = await listDriveChildren(stateDir.id);
    const snapFile = stateChildren.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === "quick.v86state",
    );
    if (!snapFile) {
      return { isStale: true, newerFiles: [] };
    }

    // Refresh live snapshot metadata on game object so Device B always gets Device A's latest snapshot
    game.hasSnapshot = true;
    game.snapshotDriveFileId = snapFile.id;
    game.snapshotMd5 = snapFile.md5Checksum;
    game.snapshotModifiedTime = snapFile.modifiedTime;
    game.snapshotSize = Number(snapFile.size) || game.snapshotSize;

    const syncMetaFile = stateChildren.find(
      (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === DRIVE_SYNC_META_NAME,
    );
    if (!syncMetaFile) {
      // No saves synced since upload -> snapshot is fresh and ready for instant boot!
      return { isStale: false, newerFiles: [] };
    }

    const snapMs = snapFile.modifiedTime ? Date.parse(snapFile.modifiedTime) : 0;
    const metaBytes = await downloadDriveFileBytes(syncMetaFile.id);
    const meta = JSON.parse(new TextDecoder("utf-8").decode(metaBytes)) as DriveSyncMeta;
    const lastSaveAt = Number(meta.lastSaveSyncAt) || 0;
    const lastSnapAt = Math.max(Number(meta.lastSnapshotAt) || 0, Number.isFinite(snapMs) ? snapMs : 0);

    if (lastSaveAt > 0 && lastSaveAt > lastSnapAt) {
      return {
        isStale: true,
        newerFiles: Array.isArray(meta.files) ? meta.files : [],
      };
    }

    return { isStale: false, newerFiles: [] };
  } catch (err) {
    console.warn("[Drive] Snapshot freshness check failed:", err);
    return { isStale: false, newerFiles: [] };
  }
}

export async function loadDriveGameSnapshot(
  game: WindowsGameConfig,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  if (!game.snapshotDriveFileId) {
    throw new Error("Google Drive에 저장된 게임 스냅샷이 없습니다.");
  }
  const scopeId = `snap:game:${game.id}`;
  const cached = await getCachedDriveFile(scopeId, "quick.v86state");
  if (
    cached &&
    isCacheFresh(cached, {
      id: game.snapshotDriveFileId,
      md5Checksum: game.snapshotMd5,
      modifiedTime: game.snapshotModifiedTime,
    })
  ) {
    onProgress?.(cached.bytes.byteLength, cached.bytes.byteLength);
    return cached.bytes.slice().buffer;
  }

  const bytes = await downloadDriveFileBytes(game.snapshotDriveFileId, onProgress);
  await putCachedDriveFile({
    scopeId,
    relPath: "quick.v86state",
    fileId: game.snapshotDriveFileId,
    md5Checksum: game.snapshotMd5,
    modifiedTime: game.snapshotModifiedTime,
    size: bytes.byteLength,
    bytes,
  });
  return bytes.buffer as ArrayBuffer;
}

export async function saveDriveGameSnapshot(
  game: WindowsGameConfig,
  stateBuffer: ArrayBuffer,
  onProgress?: (loaded: number, total: number) => void,
): Promise<DriveFileMeta> {
  const folderId = await resolveDriveGameFolderId(game);
  const stateDir = await findOrCreateDriveFolder(".state", folderId);
  const children = await listDriveChildren(stateDir.id);
  const existing = children.find(
    (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === "quick.v86state",
  );
  const bytes = new Uint8Array(stateBuffer);
  const meta = existing
    ? await updateDriveFileBytes(existing.id, bytes, "application/octet-stream", onProgress)
    : await uploadNewDriveFile(stateDir.id, "quick.v86state", bytes, "application/octet-stream", onProgress);

  game.hasSnapshot = true;
  game.snapshotDriveFileId = meta.id;
  game.snapshotMd5 = meta.md5Checksum;
  game.snapshotModifiedTime = meta.modifiedTime;
  game.snapshotSize = bytes.byteLength;

  if (cachedDriveSession) {
    const cachedGame = cachedDriveSession.games.find((g) => g.id === game.id);
    if (cachedGame) {
      cachedGame.hasSnapshot = true;
      cachedGame.snapshotDriveFileId = meta.id;
      cachedGame.snapshotMd5 = meta.md5Checksum;
      cachedGame.snapshotModifiedTime = meta.modifiedTime;
      cachedGame.snapshotSize = bytes.byteLength;
    }
    persistDriveCatalog(cachedDriveSession);
  }

  const snapTs = meta.modifiedTime ? Date.parse(meta.modifiedTime) : Date.now();
  await writeDriveSyncMeta(folderId, {
    lastSnapshotAt: Number.isFinite(snapTs) ? snapTs : Date.now(),
    lastSaveSyncAt: 0,
    files: [],
  });

  await putCachedDriveFile({
    scopeId: `snap:game:${game.id}`,
    relPath: "quick.v86state",
    fileId: meta.id,
    md5Checksum: meta.md5Checksum,
    modifiedTime: meta.modifiedTime,
    size: bytes.byteLength,
    bytes,
  });
  return meta;
}

export async function loadDriveOsSnapshot(
  osImage: OsImageConfig,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  if (!osImage.snapshotDriveFileId) {
    throw new Error("Google Drive에 저장된 OS 스냅샷이 없습니다.");
  }
  const scopeId = `snap:os:${osImage.fileName}`;
  const cached = await getCachedDriveFile(scopeId, `${osImage.fileName}.v86state`);
  if (
    cached &&
    isCacheFresh(cached, {
      id: osImage.snapshotDriveFileId,
      md5Checksum: osImage.snapshotMd5,
      modifiedTime: osImage.snapshotModifiedTime,
    })
  ) {
    onProgress?.(cached.bytes.byteLength, cached.bytes.byteLength);
    return cached.bytes.slice().buffer;
  }

  const bytes = await downloadDriveFileBytes(osImage.snapshotDriveFileId, onProgress);
  await putCachedDriveFile({
    scopeId,
    relPath: `${osImage.fileName}.v86state`,
    fileId: osImage.snapshotDriveFileId,
    md5Checksum: osImage.snapshotMd5,
    modifiedTime: osImage.snapshotModifiedTime,
    size: bytes.byteLength,
    bytes,
  });
  return bytes.buffer as ArrayBuffer;
}

export async function saveDriveOsSnapshot(
  osImage: OsImageConfig,
  stateBuffer: ArrayBuffer,
  onProgress?: (loaded: number, total: number) => void,
): Promise<DriveFileMeta> {
  const root = await findOrCreateDriveFolder(GOOGLE_DRIVE_ROOT_FOLDER_NAME, "root");
  const targetOsDirId = osFolderId || (await findOrCreateDriveFolder("_os", root.id)).id;
  osFolderId = targetOsDirId;
  const statesDir = await findOrCreateDriveFolder(".states", targetOsDirId);
  const fileName = `${osImage.fileName}.v86state`;
  const children = await listDriveChildren(statesDir.id);
  const existing = children.find(
    (f) => f.mimeType !== DRIVE_FOLDER_MIME && f.name.toLowerCase() === fileName.toLowerCase(),
  );
  const bytes = new Uint8Array(stateBuffer);
  const meta = existing
    ? await updateDriveFileBytes(existing.id, bytes, "application/octet-stream", onProgress)
    : await uploadNewDriveFile(statesDir.id, fileName, bytes, "application/octet-stream", onProgress);

  osImage.hasSnapshot = true;
  osImage.snapshotDriveFileId = meta.id;
  osImage.snapshotMd5 = meta.md5Checksum;
  osImage.snapshotModifiedTime = meta.modifiedTime;
  osImage.snapshotSize = bytes.byteLength;

  await putCachedDriveFile({
    scopeId: `snap:os:${osImage.fileName}`,
    relPath: fileName,
    fileId: meta.id,
    md5Checksum: meta.md5Checksum,
    modifiedTime: meta.modifiedTime,
    size: bytes.byteLength,
    bytes,
  });
  return meta;
}

/**
 * Resolve a Google Drive CD-Audio track (`gdrive://<fileId>`) into a cached Blob URL
 * so HTMLAudioElement can play it without needing Authorization headers.
 */
export async function resolveDriveCdAudioTrackUrl(
  gameId: string,
  track: CdAudioTrackInfo,
): Promise<string> {
  const fileId =
    track.driveFileId ||
    (track.url.startsWith("gdrive://") ? track.url.slice("gdrive://".length) : "");
  if (!fileId) return track.url;

  const memKey = `${gameId}:${fileId}:${track.driveMd5 || track.driveModifiedTime || ""}`;
  const existingUrl = driveBlobUrlCache.get(memKey);
  if (existingUrl) return existingUrl;

  const scopeId = `cdaudio:${gameId}`;
  const cached = await getCachedDriveFile(scopeId, track.fileName);
  let bytes: Uint8Array;
  if (
    cached &&
    isCacheFresh(cached, {
      id: fileId,
      md5Checksum: track.driveMd5,
      modifiedTime: track.driveModifiedTime,
    })
  ) {
    bytes = cached.bytes;
  } else {
    bytes = await downloadDriveFileBytes(fileId);
    await putCachedDriveFile({
      scopeId,
      relPath: track.fileName,
      fileId,
      md5Checksum: track.driveMd5,
      modifiedTime: track.driveModifiedTime,
      size: bytes.byteLength,
      bytes,
    });
  }

  const blob = new Blob([bytes as unknown as BlobPart], { type: guessMimeType(track.fileName) });
  const blobUrl = URL.createObjectURL(blob);
  driveBlobUrlCache.set(memKey, blobUrl);
  return blobUrl;
}

// ---------------------------------------------------------------------------
// Local Folder -> Google Drive/Web-Windows Upload (with Resumable Upload & MD5 dedup)
// ---------------------------------------------------------------------------

interface LocalUploadItem {
  relPath: string;
  size: number;
  getFile: () => Promise<File>;
}

async function collectWindowsDirForUpload(
  dirHandle: any,
  prefix = "",
): Promise<LocalUploadItem[]> {
  const results: LocalUploadItem[] = [];
  for await (const [name, entry] of dirHandle.entries()) {
    if (name.startsWith(".")) {
      if (!(entry.kind === "directory" && ALLOWED_HIDDEN_UPLOAD_DIRS.has(name))) {
        continue;
      }
    }
    const relPath = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === "directory") {
      const nested = await collectWindowsDirForUpload(entry, relPath);
      results.push(...nested);
    } else if (entry.kind === "file") {
      const file: File = await entry.getFile();
      results.push({
        relPath,
        size: file.size,
        getFile: async () => file,
      });
    }
  }
  return results;
}

export async function uploadWindowsDirHandleToGoogleDrive(
  dirHandle: any,
  onProgress?: (progress: DriveUploadProgress) => void,
): Promise<{ uploaded: number; skipped: number; total: number }> {
  const entries = await collectWindowsDirForUpload(dirHandle);
  return uploadWindowsEntriesToGoogleDrive(dirHandle.name, entries, onProgress);
}

export async function uploadWindowsFileListToGoogleDrive(
  fileList: FileList,
  onProgress?: (progress: DriveUploadProgress) => void,
): Promise<{ uploaded: number; skipped: number; total: number }> {
  const rawFiles = Array.from(fileList);
  if (rawFiles.length === 0) return { uploaded: 0, skipped: 0, total: 0 };
  const firstRel = (rawFiles[0] as any).webkitRelativePath || rawFiles[0].name;
  const rootName = firstRel.split("/")[0] || `win_game_${Date.now()}`;

  const entries: LocalUploadItem[] = [];
  for (const file of rawFiles) {
    const fullRel: string = (file as any).webkitRelativePath || file.name;
    const parts = fullRel.split("/").filter(Boolean);
    const relParts = parts.length > 1 ? parts.slice(1) : [file.name];
    if (relParts.length === 0) continue;
    // Skip disallowed hidden dirs/files (allow .state, .states, .cdaudio)
    let skip = false;
    for (let i = 0; i < relParts.length; i++) {
      const seg = relParts[i];
      const isDir = i < relParts.length - 1;
      if (seg.startsWith(".") && !(isDir && ALLOWED_HIDDEN_UPLOAD_DIRS.has(seg))) {
        skip = true;
        break;
      }
    }
    if (skip) continue;
    entries.push({
      relPath: relParts.join("/"),
      size: file.size,
      getFile: async () => file,
    });
  }

  return uploadWindowsEntriesToGoogleDrive(rootName, entries, onProgress);
}

async function uploadWindowsEntriesToGoogleDrive(
  pickedFolderName: string,
  entries: LocalUploadItem[],
  onProgress?: (progress: DriveUploadProgress) => void,
): Promise<{ uploaded: number; skipped: number; total: number }> {
  if (entries.length === 0) {
    throw new Error("업로드할 파일이 폴더 안에 없습니다.");
  }

  const rootFolder = await findOrCreateDriveFolder(GOOGLE_DRIVE_ROOT_FOLDER_NAME, "root");

  // Detect whether user picked a single game folder (e.g. ekd2/) vs the whole ~/games/windows collection (contains _os/ or game subfolders)
  const isSingleGameFolder =
    pickedFolderName !== "_os" &&
    entries.some((e) => {
      if (e.relPath.includes("/")) return false;
      const lower = e.relPath.toLowerCase();
      return lower === "game.json" || isExecutable(e.relPath);
    });
  const isOsFolderOnly = pickedFolderName === "_os";

  const targetFolder =
    isSingleGameFolder || isOsFolderOnly
      ? await findOrCreateDriveFolder(pickedFolderName, rootFolder.id)
      : rootFolder;

  const existingTree = await listDriveFolderTreeRecursive(targetFolder.id, {
    allowedHiddenDirs: ALLOWED_HIDDEN_UPLOAD_DIRS,
  });
  const existingByUpperPath = new Map<string, DriveTreeEntry>();
  for (const item of existingTree) {
    existingByUpperPath.set(item.relPath.toUpperCase(), item);
  }

  // Pre-create subdirectories sequentially to avoid duplicate folders
  const folderCache = new Map<string, string>();
  const uniqueDirPaths = new Set<string>();
  for (const entry of entries) {
    const parts = entry.relPath.split("/").filter(Boolean);
    parts.pop();
    if (parts.length > 0) uniqueDirPaths.add(parts.join("/"));
  }
  const sortedDirPaths = Array.from(uniqueDirPaths).sort(
    (a, b) => a.split("/").length - b.split("/").length,
  );
  for (const dirPath of sortedDirPaths) {
    await ensureDriveFolderPath(targetFolder.id, dirPath.split("/"), folderCache);
  }

  // Upload smaller files with concurrency=4 first, then large files (>16MB) sequentially for stability
  const smallEntries = entries.filter((e) => e.size <= 16 * 1024 * 1024);
  const largeEntries = entries.filter((e) => e.size > 16 * 1024 * 1024);

  let uploaded = 0;
  let skipped = 0;
  const total = entries.length;

  const processOne = async (entry: LocalUploadItem) => {
    const existing = existingByUpperPath.get(entry.relPath.toUpperCase());
    const file = await entry.getFile();

    // Exact MD5 dedup for files <= 32MB; exact byte-size skip for huge disk/snapshot images (>32MB)
    if (existing && Number(existing.file.size) === file.size) {
      if (file.size <= 32 * 1024 * 1024 && existing.file.md5Checksum) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (md5Hex(bytes) === existing.file.md5Checksum.toLowerCase()) {
          skipped += 1;
          onProgress?.({ uploaded, skipped, total, currentFile: `${entry.relPath} (변경 없음)` });
          return;
        }
        const mime = guessMimeType(entry.relPath);
        await updateDriveFileBytes(existing.file.id, bytes, mime);
        uploaded += 1;
        onProgress?.({ uploaded, skipped, total, currentFile: `${entry.relPath} (갱신됨)` });
        return;
      }
      if (file.size > 32 * 1024 * 1024) {
        skipped += 1;
        onProgress?.({ uploaded, skipped, total, currentFile: `${entry.relPath} (이미 업로드됨)` });
        return;
      }
    }

    const mime = guessMimeType(entry.relPath);
    const payload: Uint8Array | Blob =
      file.size > 4 * 1024 * 1024 ? file : new Uint8Array(await file.arrayBuffer());

    const reportLargeProgress = (loaded: number, totalBytes: number) => {
      if (totalBytes > 4 * 1024 * 1024) {
        const pct = Math.min(100, Math.round((loaded / totalBytes) * 100));
        onProgress?.({
          uploaded,
          skipped,
          total,
          currentFile: `${entry.relPath} (${formatBytes(loaded)} / ${formatBytes(totalBytes)}, ${pct}%)`,
        });
      }
    };

    if (existing) {
      await updateDriveFileBytes(existing.file.id, payload, mime, reportLargeProgress);
    } else {
      const parts = entry.relPath.split("/").filter(Boolean);
      const fileName = parts.pop()!;
      const parentId =
        parts.length > 0
          ? await ensureDriveFolderPath(targetFolder.id, parts, folderCache)
          : targetFolder.id;
      await uploadNewDriveFile(parentId, fileName, payload, mime, reportLargeProgress);
    }

    uploaded += 1;
    onProgress?.({
      uploaded,
      skipped,
      total,
      currentFile: existing ? `${entry.relPath} (갱신됨)` : entry.relPath,
    });
  };

  await runWithConcurrency(smallEntries, 4, processOne);
  for (const large of largeEntries) {
    await processOne(large);
  }

  return { uploaded, skipped, total };
}
