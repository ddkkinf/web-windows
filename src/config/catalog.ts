import { VirtualFileEntry } from "../fs/fat16-image";

export type OsSourceType = "local-server" | "browser-dir" | "google-drive" | "custom-file";
export type GameSourceType = "local-dir" | "browser-dir" | "google-drive" | "custom-image";

export interface OsImageConfig {
  id: string;
  name: string;
  fileName: string;
  size: number;
  kind: "hda" | "cdrom" | "fda";
  recommendedRamMb: number;
  url?: string;
  file?: File;
  localPath: string;
  hasSnapshot: boolean;
  snapshotUrl?: string;
  snapshotSize?: number;
  sourceType: OsSourceType;
  driveFileId?: string;
  driveMd5?: string;
  driveModifiedTime?: string;
  snapshotDriveFileId?: string;
  snapshotMd5?: string;
  snapshotModifiedTime?: string;
}

export interface CdAudioTrackInfo {
  /** 1-based CD track number (e.g. 2..20 on Mixed-Mode CD where Track 1 is Data) */
  track: number;
  fileName: string;
  url: string;
  durationSec: number;
  driveFileId?: string;
  driveMd5?: string;
  driveModifiedTime?: string;
}

export interface WindowsGameConfig {
  id: string;
  title: string;
  originalTitle?: string;
  version?: string;
  releaseYear?: number;
  developer?: string;
  genre?: string;
  description?: string;
  entry?: string;
  executables: string[];
  cdromFile?: string;
  cdromUrl?: string;
  cdromSize?: number;
  cdromDriveFileId?: string;
  cdromDriveMd5?: string;
  cdromDriveModifiedTime?: string;
  cdAudioTracks?: CdAudioTrackInfo[];
  cdAudioVolumeLabel?: string;
  standaloneDiskFile?: string;
  standaloneDiskUrl?: string;
  standaloneDiskSize?: number;
  standaloneDiskDriveFileId?: string;
  standaloneDiskDriveMd5?: string;
  standaloneDiskDriveModifiedTime?: string;
  bundleUrl?: string;
  hasFolderFiles: boolean;
  folderFilesSize: number;
  osImage?: string;
  ramMb?: number;
  vgaRamMb?: number;
  bpp?: number;
  resolution?: string;
  exeFormat?: "win16" | "win32" | "dos";
  bootMode: "os-plus-hdb" | "standalone-hda";
  coverImage?: string;
  badge?: string;
  category?: string;
  sourceType: GameSourceType;
  localPath: string;
  totalSize: number;
  hasSnapshot: boolean;
  snapshotUrl?: string;
  snapshotSize?: number;
  snapshotDriveFileId?: string;
  snapshotMd5?: string;
  snapshotModifiedTime?: string;
  driveFolderId?: string;
  order?: number;
  /** Optional custom File handles when launched directly without folder */
  customDiskFile?: File;
  customCdromFile?: File;
}

export interface WindowsCatalogResponse {
  gamesDir: string;
  displayDir: string;
  osDir: string;
  osImages: OsImageConfig[];
  games: WindowsGameConfig[];
  isStaticHost?: boolean;
}

export interface LaunchSession {
  game: WindowsGameConfig | null; // null = Boot OS Desktop directly
  osImage: OsImageConfig | null;
  ramMb: number;
  vgaRamMb: number;
  restoreSnapshot: boolean;
  /** Which snapshot to restore if restoreSnapshot is true */
  snapshotKind?: "game" | "os";
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function fetchLocalWindowsCatalog(): Promise<WindowsCatalogResponse> {
  try {
    const res = await fetch("/api/win-games", { cache: "no-store" });
    const contentType = res.headers.get("content-type") || "";
    if (res.ok && contentType.includes("application/json")) {
      return (await res.json()) as WindowsCatalogResponse;
    }
  } catch {
    // Running on static host (e.g. GitHub Pages)
  }

  return {
    gamesDir: "",
    displayDir: "로컬 폴더를 선택하세요",
    osDir: "_os",
    osImages: [],
    games: [],
    isStaticHost: true,
  };
}

/**
 * Download and unpack the binary bundle produced by /api/win-games/games/:id/bundle
 */
export async function fetchLocalGameBundle(
  bundleUrl: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<VirtualFileEntry[]> {
  const res = await fetch(bundleUrl, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`게임 폴더 번들 다운로드 실패 (HTTP ${res.status})`);
  }

  const total = Number(res.headers.get("content-length") || 0);
  let buf: ArrayBuffer;

  if (res.body && onProgress) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        onProgress(loaded, total);
      }
    }
    const merged = new Uint8Array(loaded);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    buf = merged.buffer;
  } else {
    buf = await res.arrayBuffer();
  }

  const dv = new DataView(buf);
  const headerLen = dv.getUint32(0, true);
  const headerJson = new TextDecoder("utf-8").decode(new Uint8Array(buf, 4, headerLen));
  const manifest = JSON.parse(headerJson) as {
    files: Array<{ path: string; offset: number; size: number }>;
  };

  const payloadStart = 4 + headerLen;
  return manifest.files.map((item) => ({
    relPath: item.path,
    data: new Uint8Array(buf, payloadStart + item.offset, item.size),
  }));
}

export async function uploadLocalWindowsFile(
  gameId: string,
  relPath: string,
  bytes: Uint8Array,
): Promise<{ ok: boolean; savedPath: string; relPath: string }> {
  const encodedId = encodeURIComponent(gameId);
  const encodedPath = encodeURIComponent(relPath);
  const res = await fetch(`/api/win-games/games/${encodedId}/files?path=${encodedPath}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes as unknown as BodyInit,
  });
  if (!res.ok) {
    throw new Error(`로컬 파일 저장 실패 (HTTP ${res.status})`);
  }
  return (await res.json()) as { ok: boolean; savedPath: string; relPath: string };
}

export async function resetLocalWindowsFiles(gameId: string): Promise<void> {
  const encodedId = encodeURIComponent(gameId);
  const res = await fetch(`/api/win-games/games/${encodedId}/reset`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`로컬 세이브 초기화 실패 (HTTP ${res.status})`);
  }
}

export async function saveLocalGameSnapshot(
  gameId: string,
  stateBuffer: ArrayBuffer,
): Promise<{ ok: boolean; bytes: number; savedPath: string }> {
  const encodedId = encodeURIComponent(gameId);
  const res = await fetch(`/api/win-games/games/${encodedId}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: stateBuffer,
  });
  if (!res.ok) {
    throw new Error(`게임 스냅샷 저장 실패 (HTTP ${res.status})`);
  }
  return (await res.json()) as { ok: boolean; bytes: number; savedPath: string };
}

export async function loadLocalGameSnapshot(gameId: string): Promise<ArrayBuffer> {
  const encodedId = encodeURIComponent(gameId);
  const res = await fetch(`/api/win-games/games/${encodedId}/state`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`게임 스냅샷 불러오기 실패 (HTTP ${res.status})`);
  }
  return res.arrayBuffer();
}

export async function loadLocalGameSaveState(
  gameId: string,
  slot = 0,
): Promise<ArrayBuffer | null> {
  const encodedId = encodeURIComponent(gameId);
  const res = await fetch(`/api/win-games/games/${encodedId}/save-state?slot=${slot}`, {
    cache: "no-store",
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`세이브 스냅샷 불러오기 실패 (HTTP ${res.status})`);
  }
  return res.arrayBuffer();
}

export async function saveLocalGameSaveState(
  gameId: string,
  bytes: Uint8Array,
  slot = 0,
): Promise<{ ok: boolean; bytes: number; savedPath: string }> {
  const encodedId = encodeURIComponent(gameId);
  const res = await fetch(`/api/win-games/games/${encodedId}/save-state?slot=${slot}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: bytes as unknown as BodyInit,
  });
  if (!res.ok) {
    throw new Error(`세이브 스냅샷 저장 실패 (HTTP ${res.status})`);
  }
  return (await res.json()) as { ok: boolean; bytes: number; savedPath: string };
}

export async function deleteLocalGameSaveState(gameId: string, slot = 0): Promise<void> {
  const encodedId = encodeURIComponent(gameId);
  await fetch(`/api/win-games/games/${encodedId}/save-state?slot=${slot}`, { method: "DELETE" });
}

export async function loadLocalGameSlotsManifest(
  gameId: string,
): Promise<Record<string, { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }>> {
  try {
    const encodedId = encodeURIComponent(gameId);
    const res = await fetch(`/api/win-games/games/${encodedId}/save-slots`, { cache: "no-store" });
    if (!res.ok) return {};
    return (await res.json()) as Record<
      string,
      { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }
    >;
  } catch {
    return {};
  }
}

export async function saveLocalGameSlotsManifest(
  gameId: string,
  manifest: Record<string, { slot: number; savedAt: number; bytes: number; thumbDataUrl?: string }>,
): Promise<void> {
  const encodedId = encodeURIComponent(gameId);
  await fetch(`/api/win-games/games/${encodedId}/save-slots`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(manifest),
  });
}

export async function checkLocalGameSnapshotFreshness(
  gameId: string,
): Promise<{ isStale: boolean; newerFiles: string[] }> {
  try {
    const encodedId = encodeURIComponent(gameId);
    const res = await fetch(`/api/win-games/games/${encodedId}/files-meta`, { cache: "no-store" });
    if (!res.ok) return { isStale: false, newerFiles: [] };
    const data = (await res.json()) as { snapshotMtimeMs: number | null; newerFiles?: string[] };
    const newerFiles = Array.isArray(data.newerFiles) ? data.newerFiles : [];
    return { isStale: newerFiles.length > 0, newerFiles };
  } catch {
    return { isStale: false, newerFiles: [] };
  }
}

export async function saveLocalOsSnapshot(
  osFileName: string,
  stateBuffer: ArrayBuffer,
): Promise<{ ok: boolean; bytes: number; savedPath: string }> {
  const encodedId = encodeURIComponent(osFileName);
  const res = await fetch(`/api/win-games/os/${encodedId}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: stateBuffer,
  });
  if (!res.ok) {
    throw new Error(`OS 부팅 스냅샷 저장 실패 (HTTP ${res.status})`);
  }
  return (await res.json()) as { ok: boolean; bytes: number; savedPath: string };
}

export async function loadLocalOsSnapshot(osFileName: string): Promise<ArrayBuffer> {
  const encodedId = encodeURIComponent(osFileName);
  const res = await fetch(`/api/win-games/os/${encodedId}/state`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`OS 부팅 스냅샷 불러오기 실패 (HTTP ${res.status})`);
  }
  return res.arrayBuffer();
}
