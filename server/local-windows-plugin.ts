import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

export interface LocalWindowsGameMeta {
  title?: string;
  originalTitle?: string;
  version?: string;
  releaseYear?: number;
  developer?: string;
  genre?: string;
  description?: string;
  entry?: string;
  osImage?: string;
  ramMb?: number;
  vgaRamMb?: number;
  bpp?: number;
  resolution?: string;
  cdrom?: string;
  bootMode?: "os-plus-hdb" | "standalone-hda";
  coverImage?: string;
  badge?: string;
  category?: string;
  order?: number;
}

export interface OsImageInfo {
  id: string;
  name: string;
  fileName: string;
  size: number;
  kind: "hda" | "cdrom" | "fda";
  recommendedRamMb: number;
  url: string;
  localPath: string;
  hasSnapshot: boolean;
  snapshotUrl?: string;
  snapshotSize?: number;
  sourceType: "local-server" | "browser-dir" | "custom-file";
}

export interface CdAudioTrackItem {
  track: number;
  fileName: string;
  url: string;
  durationSec: number;
}

export interface WindowsGameItem {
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
  cdAudioTracks?: CdAudioTrackItem[];
  cdAudioVolumeLabel?: string;
  standaloneDiskFile?: string;
  standaloneDiskUrl?: string;
  standaloneDiskSize?: number;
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
  sourceType: "local-dir" | "browser-dir" | "custom-image";
  localPath: string;
  totalSize: number;
  hasSnapshot: boolean;
  snapshotUrl?: string;
  snapshotSize?: number;
  order?: number;
}

const IGNORED_META_FILES = new Set([
  "game.json",
  "cover.png",
  "cover.jpg",
  "cover.jpeg",
  "cover.webp",
  "thumbnail.png",
]);

const COVER_CANDIDATES: Array<{ name: string; mime: string }> = [
  { name: "cover.png", mime: "image/png" },
  { name: "cover.jpg", mime: "image/jpeg" },
  { name: "cover.jpeg", mime: "image/jpeg" },
  { name: "cover.webp", mime: "image/webp" },
  { name: "thumbnail.png", mime: "image/png" },
];

const HELPER_BINARIES = new Set([
  "UNINST.EXE",
  "UNINSTALL.EXE",
  "UNINS000.EXE",
  "SETUP.EXE",
  "INSTALL.EXE",
  "DXSETUP.EXE",
  "AUTORUN.EXE",
  "REGSVR32.EXE",
  "UPDATE.EXE",
]);

const OS_IMAGE_EXTS = new Set([".img", ".vhd", ".raw", ".bin", ".iso", ".flp", ".ima"]);

function isDiskImageExt(fileName: string): boolean {
  return OS_IMAGE_EXTS.has(path.extname(fileName).toLowerCase());
}

function inferOsKind(fileName: string, size: number): "hda" | "cdrom" | "fda" {
  const ext = path.extname(fileName).toLowerCase();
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

function detectExeFormat(absPath: string): "win16" | "win32" | "dos" | undefined {
  try {
    const fd = fs.openSync(absPath, "r");
    try {
      const header = Buffer.alloc(64);
      const bytesRead = fs.readSync(fd, header, 0, 64, 0);
      if (bytesRead < 64 || header[0] !== 0x4d || header[1] !== 0x5a) return undefined; // MZ
      const newHeaderOffset = header.readUInt32LE(0x3c);
      if (newHeaderOffset < 64 || newHeaderOffset > 10 * 1024 * 1024) return "dos";
      const sig = Buffer.alloc(4);
      const sigRead = fs.readSync(fd, sig, 0, 4, newHeaderOffset);
      if (sigRead < 2) return "dos";
      if (sig[0] === 0x50 && sig[1] === 0x45) return "win32"; // PE
      if (sig[0] === 0x4e && sig[1] === 0x45) return "win16"; // NE (Win 3.1 / Win16)
      return "dos";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function isExecutable(relPath: string): boolean {
  const ext = path.extname(relPath).toUpperCase();
  return ext === ".EXE" || ext === ".BAT" || ext === ".COM";
}

function pickDefaultEntry(executables: string[]): string | undefined {
  if (executables.length === 0) return undefined;
  const rootExecs = executables.filter((e) => !e.includes("/"));
  const pool = rootExecs.length > 0 ? rootExecs : executables;
  const nonHelper = pool.filter(
    (e) => !HELPER_BINARIES.has(path.basename(e).toUpperCase()),
  );
  const candidates = nonHelper.length > 0 ? nonHelper : pool;
  const exe = candidates.find((e) => e.toUpperCase().endsWith(".EXE"));
  return exe || candidates[0];
}

interface ScannedFile {
  relPath: string;
  absPath: string;
  size: number;
}

function scanDirectoryFiles(rootDir: string): ScannedFile[] {
  const result: ScannedFile[] = [];

  function walk(currentDir: string, prefix: string) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!prefix && IGNORED_META_FILES.has(entry.name.toLowerCase())) continue;

      const absPath = path.join(currentDir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(absPath);
        result.push({ relPath, absPath, size: stat.size });
      }
    }
  }

  walk(rootDir, "");
  return result;
}

function readJsonIfExists<T>(filePath: string): T | undefined {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
    }
  } catch {
    // Ignore malformed JSON
  }
  return undefined;
}

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
};

function inferAudioMime(fileName: string): string {
  return AUDIO_MIME_BY_EXT[path.extname(fileName).toLowerCase()] || "application/octet-stream";
}

function scanCdAudioTracks(
  folderPath: string,
  encodedGameId: string,
): { tracks: CdAudioTrackItem[]; volumeLabel?: string } | undefined {
  const cdDir = path.join(folderPath, ".cdaudio");
  if (!fs.existsSync(cdDir) || !fs.statSync(cdDir).isDirectory()) {
    return undefined;
  }

  const manifest = readJsonIfExists<{
    volumeLabel?: string;
    tracks?: Array<{ track: number; file: string; durationSec?: number }>;
  }>(path.join(cdDir, "tracks.json"));

  if (manifest && Array.isArray(manifest.tracks) && manifest.tracks.length > 0) {
    const tracks: CdAudioTrackItem[] = [];
    for (const item of manifest.tracks) {
      if (!item.file || item.file.includes("/") || item.file.includes("\\")) continue;
      const abs = path.join(cdDir, item.file);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      tracks.push({
        track: Number(item.track),
        fileName: item.file,
        url: `/api/win-games/games/${encodedGameId}/cdaudio/${encodeURIComponent(item.file)}`,
        durationSec: typeof item.durationSec === "number" && item.durationSec > 0 ? item.durationSec : 180,
      });
    }
    tracks.sort((a, b) => a.track - b.track);
    if (tracks.length > 0) {
      return { tracks, volumeLabel: manifest.volumeLabel };
    }
  }

  const entries = fs
    .readdirSync(cdDir, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith(".") && Boolean(AUDIO_MIME_BY_EXT[path.extname(d.name).toLowerCase()]))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  if (entries.length === 0) return undefined;
  return {
    volumeLabel: manifest?.volumeLabel,
    tracks: entries.map((fileName, idx) => ({
      track: idx + 2,
      fileName,
      url: `/api/win-games/games/${encodedGameId}/cdaudio/${encodeURIComponent(fileName)}`,
      durationSec: 180,
    })),
  };
}

function findCoverFile(folderPath: string): { absPath: string; mime: string; mtimeMs: number } | undefined {
  for (const candidate of COVER_CANDIDATES) {
    const absPath = path.join(folderPath, candidate.name);
    if (fs.existsSync(absPath)) {
      const stat = fs.statSync(absPath);
      if (stat.isFile()) {
        return { absPath, mime: candidate.mime, mtimeMs: stat.mtimeMs };
      }
    }
  }
  return undefined;
}

function formatDisplayPath(absPath: string): string {
  const home = os.homedir();
  if (absPath === home) return "~";
  if (absPath.startsWith(home + path.sep)) {
    return "~/" + absPath.slice(home.length + 1);
  }
  return absPath;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

/**
 * Stream a large binary file (.img / .iso / .v86state) with full HTTP Range support
 * so v86 can asynchronously read only requested disk sectors.
 */
function streamFileWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  absPath: string,
  contentType = "application/octet-stream",
) {
  const stat = fs.statSync(absPath);
  const totalSize = stat.size;
  const rangeHeader = req.headers.range;

  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "HEAD") {
    res.statusCode = 200;
    res.setHeader("Content-Length", totalSize);
    res.end();
    return;
  }

  if (rangeHeader) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : totalSize - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= totalSize) end = totalSize - 1;
      if (start > end || start >= totalSize) {
        res.statusCode = 416;
        res.setHeader("Content-Range", `bytes */${totalSize}`);
        res.end();
        return;
      }

      const chunkSize = end - start + 1;
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
      res.setHeader("Content-Length", chunkSize);
      fs.createReadStream(absPath, { start, end }).pipe(res);
      return;
    }
  }

  res.statusCode = 200;
  res.setHeader("Content-Length", totalSize);
  fs.createReadStream(absPath).pipe(res);
}

export function localWindowsPlugin(customGamesDir?: string): Plugin {
  const gamesDir = path.resolve(
    customGamesDir ||
      process.env.WINDOWS_GAMES_DIR ||
      path.join(os.homedir(), "games", "windows"),
  );
  const osDir = path.join(gamesDir, "_os");

  const ensureDirs = () => {
    if (!fs.existsSync(gamesDir)) {
      fs.mkdirSync(gamesDir, { recursive: true });
    }
    if (!fs.existsSync(osDir)) {
      fs.mkdirSync(osDir, { recursive: true });
    }
  };

  function resolveSafeChild(baseDir: string, entryId: string): string | null {
    if (!entryId || entryId.includes("/") || entryId.includes("\\") || entryId.startsWith(".")) {
      return null;
    }
    const resolved = path.resolve(baseDir, entryId);
    if (!resolved.startsWith(baseDir + path.sep)) {
      return null;
    }
    return resolved;
  }

  function scanOsImages(): OsImageInfo[] {
    ensureDirs();
    const images: OsImageInfo[] = [];

    const scanFolder = (dirPath: string, prefix: string) => {
      if (!fs.existsSync(dirPath)) return;
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const d of entries) {
        if (d.name.startsWith(".") || !d.isFile()) continue;
        if (!isDiskImageExt(d.name)) continue;
        if (d.name.toLowerCase() === "games.img") continue;

        const absPath = path.join(dirPath, d.name);
        const stat = fs.statSync(absPath);
        const id = prefix ? `${prefix}/${d.name}` : d.name;
        const encodedId = encodeURIComponent(d.name);
        const kind = inferOsKind(d.name, stat.size);
        const { name, ramMb } = inferOsLabelAndRam(d.name);

        const stateFile = path.join(osDir, ".states", `${d.name}.v86state`);
        const hasSnapshot = fs.existsSync(stateFile);
        const snapshotSize = hasSnapshot ? fs.statSync(stateFile).size : undefined;

        images.push({
          id,
          name,
          fileName: d.name,
          size: stat.size,
          kind,
          recommendedRamMb: ramMb,
          url: `/api/win-games/os/${encodedId}/image`,
          localPath: formatDisplayPath(absPath),
          hasSnapshot,
          snapshotUrl: hasSnapshot ? `/api/win-games/os/${encodedId}/state` : undefined,
          snapshotSize,
          sourceType: "local-server",
        });
      }
    };

    scanFolder(osDir, "");

    const kindOrder: Record<OsImageInfo["kind"], number> = { hda: 0, cdrom: 1, fda: 2 };
    images.sort((a, b) => {
      const kd = kindOrder[a.kind] - kindOrder[b.kind];
      if (kd !== 0) return kd;
      return a.name.localeCompare(b.name, "ko");
    });
    return images;
  }

  function scanGames(): WindowsGameItem[] {
    ensureDirs();
    const dirEntries = fs.readdirSync(gamesDir, { withFileTypes: true });
    const games: WindowsGameItem[] = [];

    for (const dirent of dirEntries) {
      if (dirent.name.startsWith(".") || dirent.name === "_os" || dirent.name === "os") {
        continue;
      }

      const fullPath = path.join(gamesDir, dirent.name);
      const encodedId = encodeURIComponent(dirent.name);

      if (dirent.isDirectory()) {
        const meta = readJsonIfExists<LocalWindowsGameMeta>(path.join(fullPath, "game.json")) ?? {};
        const files = scanDirectoryFiles(fullPath);
        if (files.length === 0) continue;

        const relPaths = files.map((f) => f.relPath);
        const isoFiles = files.filter((f) => f.relPath.toLowerCase().endsWith(".iso"));
        const diskFiles = files.filter((f) => {
          const ext = path.extname(f.relPath).toLowerCase();
          return (ext === ".img" || ext === ".vhd") && f.size > 4 * 1024 * 1024;
        });

        const selectedCdrom = meta.cdrom
          ? files.find((f) => f.relPath.toLowerCase() === meta.cdrom!.toLowerCase())
          : isoFiles[0];

        const rawExecs = relPaths.filter(isExecutable);
        const entry = meta.entry || pickDefaultEntry(rawExecs);
        const orderedExecs = entry
          ? [entry, ...rawExecs.filter((e) => e.toUpperCase() !== entry.toUpperCase())]
          : rawExecs;

        // Files that go onto the writable FAT16 D: drive (exclude large .iso / standalone .img)
        const excludedRelPaths = new Set<string>();
        if (selectedCdrom) excludedRelPaths.add(selectedCdrom.relPath);
        for (const df of diskFiles) excludedRelPaths.add(df.relPath);

        const folderFiles = files.filter((f) => !excludedRelPaths.has(f.relPath));
        const folderFilesSize = folderFiles.reduce((s, f) => s + f.size, 0);
        const totalSize = files.reduce((s, f) => s + f.size, 0);

        const isStandalone =
          meta.bootMode === "standalone-hda" ||
          (diskFiles.length > 0 && rawExecs.length === 0 && !selectedCdrom);
        const standaloneDisk = isStandalone ? diskFiles[0] : undefined;

        const cover = findCoverFile(fullPath);
        const coverImage =
          meta.coverImage ||
          (cover
            ? `/api/win-games/games/${encodedId}/cover?t=${Math.floor(cover.mtimeMs)}`
            : undefined);

        const stateFile = path.join(fullPath, ".state", "quick.v86state");
        const hasSnapshot = fs.existsSync(stateFile);
        const snapshotSize = hasSnapshot ? fs.statSync(stateFile).size : undefined;

        const entryFile = entry
          ? files.find((f) => f.relPath.toUpperCase() === entry.toUpperCase())
          : undefined;
        const exeFormat = entryFile ? detectExeFormat(entryFile.absPath) : undefined;
        const cdAudio = scanCdAudioTracks(fullPath, encodedId);

        games.push({
          id: dirent.name,
          title: meta.title || dirent.name,
          originalTitle: meta.originalTitle,
          version: meta.version,
          releaseYear: meta.releaseYear,
          developer: meta.developer,
          genre: meta.genre || (selectedCdrom ? "Windows CD-ROM 게임" : "Windows 게임"),
          description: meta.description || `${formatDisplayPath(fullPath)} 로컬 Windows 게임`,
          entry,
          executables: orderedExecs,
          cdromFile: selectedCdrom?.relPath,
          cdromUrl: selectedCdrom
            ? `/api/win-games/games/${encodedId}/cdrom?file=${encodeURIComponent(selectedCdrom.relPath)}`
            : undefined,
          cdromSize: selectedCdrom?.size,
          cdAudioTracks: cdAudio?.tracks,
          cdAudioVolumeLabel: cdAudio?.volumeLabel,
          standaloneDiskFile: standaloneDisk?.relPath,
          standaloneDiskUrl: standaloneDisk
            ? `/api/win-games/games/${encodedId}/disk?file=${encodeURIComponent(standaloneDisk.relPath)}`
            : undefined,
          standaloneDiskSize: standaloneDisk?.size,
          bundleUrl: folderFiles.length > 0 ? `/api/win-games/games/${encodedId}/bundle` : undefined,
          hasFolderFiles: folderFiles.length > 0,
          folderFilesSize,
          osImage: meta.osImage,
          ramMb: meta.ramMb,
          vgaRamMb: meta.vgaRamMb,
          bpp: meta.bpp ?? (exeFormat === "win16" ? 8 : undefined),
          resolution: meta.resolution ?? (exeFormat === "win16" ? "640x480" : undefined),
          exeFormat,
          bootMode: isStandalone ? "standalone-hda" : "os-plus-hdb",
          coverImage,
          badge:
            meta.badge ||
            (isStandalone ? "단독 VM 이미지" : selectedCdrom ? "CD-ROM + D:" : "D: 드라이브 마운트"),
          category: meta.category,
          sourceType: "local-dir",
          localPath: formatDisplayPath(fullPath),
          totalSize,
          hasSnapshot,
          snapshotUrl: hasSnapshot ? `/api/win-games/games/${encodedId}/state` : undefined,
          snapshotSize,
          order: meta.order,
        });
      } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith(".iso")) {
        const baseName = dirent.name.slice(0, -4);
        const stat = fs.statSync(fullPath);
        const meta = readJsonIfExists<LocalWindowsGameMeta>(path.join(gamesDir, `${baseName}.json`)) ?? {};
        games.push({
          id: dirent.name,
          title: meta.title || baseName,
          originalTitle: meta.originalTitle,
          version: meta.version,
          releaseYear: meta.releaseYear,
          developer: meta.developer,
          genre: meta.genre || "Windows CD-ROM (.iso)",
          description: meta.description || `${formatDisplayPath(fullPath)} ISO 디스크 이미지`,
          executables: [],
          cdromFile: dirent.name,
          cdromUrl: `/api/win-games/games/${encodedId}/cdrom`,
          cdromSize: stat.size,
          hasFolderFiles: false,
          folderFilesSize: 0,
          osImage: meta.osImage,
          ramMb: meta.ramMb,
          vgaRamMb: meta.vgaRamMb,
          bootMode: "os-plus-hdb",
          coverImage: meta.coverImage,
          badge: meta.badge || "로컬 ISO",
          category: meta.category,
          sourceType: "local-dir",
          localPath: formatDisplayPath(fullPath),
          totalSize: stat.size,
          hasSnapshot: false,
          order: meta.order,
        });
      }
    }

    games.sort((a, b) => {
      const orderA = a.order ?? Number.MAX_SAFE_INTEGER;
      const orderB = b.order ?? Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return a.title.localeCompare(b.title, "ko");
    });

    return games;
  }

  async function handleMiddleware(
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ) {
    if (!req.url || !req.url.startsWith("/api/win-games")) {
      next();
      return;
    }

    try {
      const parsedUrl = new URL(req.url, "http://localhost");
      const subPath = parsedUrl.pathname.slice("/api/win-games".length);

      // GET /api/win-games -> full catalog of OS images & Windows games
      if ((subPath === "" || subPath === "/") && req.method === "GET") {
        const osImages = scanOsImages();
        const games = scanGames();
        sendJson(res, 200, {
          gamesDir,
          displayDir: formatDisplayPath(gamesDir),
          osDir: formatDisplayPath(osDir),
          osImages,
          games,
        });
        return;
      }

      // OS image routes: /api/win-games/os/:osId/:action
      const osMatch = subPath.match(/^\/os\/([^/]+)\/(.+)$/);
      if (osMatch) {
        const osFileName = decodeURIComponent(osMatch[1]);
        const action = osMatch[2];
        const targetOsPath = resolveSafeChild(osDir, osFileName);
        if (!targetOsPath || !fs.existsSync(targetOsPath)) {
          sendJson(res, 404, { error: "OS image not found" });
          return;
        }

        if (action === "image" && (req.method === "GET" || req.method === "HEAD")) {
          streamFileWithRange(req, res, targetOsPath);
          return;
        }

        const statesDir = path.join(osDir, ".states");
        const statePath = path.join(statesDir, `${osFileName}.v86state`);

        if (action === "state" && req.method === "GET") {
          if (!fs.existsSync(statePath)) {
            sendJson(res, 404, { error: "OS snapshot not found" });
            return;
          }
          streamFileWithRange(req, res, statePath);
          return;
        }

        if (action === "state" && req.method === "PUT") {
          fs.mkdirSync(statesDir, { recursive: true });
          const body = await readRequestBody(req);
          const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, body);
          fs.renameSync(tmp, statePath);
          sendJson(res, 200, {
            ok: true,
            bytes: body.byteLength,
            savedPath: formatDisplayPath(statePath),
          });
          return;
        }

        if (action === "state" && req.method === "DELETE") {
          if (fs.existsSync(statePath)) {
            fs.unlinkSync(statePath);
          }
          sendJson(res, 200, { ok: true });
          return;
        }

        sendJson(res, 404, { error: "Unknown OS endpoint" });
        return;
      }

      // Game routes: /api/win-games/games/:id/:action
      const gameMatch = subPath.match(/^\/games\/([^/]+)\/(.+)$/);
      if (!gameMatch) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      const gameId = decodeURIComponent(gameMatch[1]);
      const action = gameMatch[2];
      const targetPath = resolveSafeChild(gamesDir, gameId);
      if (!targetPath || !fs.existsSync(targetPath)) {
        sendJson(res, 404, { error: "Game not found" });
        return;
      }

      // GET /cover
      if (action === "cover" && req.method === "GET") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 404, { error: "No cover" });
          return;
        }
        const cover = findCoverFile(targetPath);
        if (!cover) {
          sendJson(res, 404, { error: "Cover not found" });
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", cover.mime);
        res.setHeader("Cache-Control", "public, max-age=3600");
        fs.createReadStream(cover.absPath).pipe(res);
        return;
      }

      // GET/HEAD /cdaudio/:fileName -> stream virtual CD-Audio tracks with HTTP Range support
      if (action.startsWith("cdaudio/") && (req.method === "GET" || req.method === "HEAD")) {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 404, { error: "No CD-Audio directory" });
          return;
        }
        const fileName = decodeURIComponent(action.slice("cdaudio/".length));
        const cdDir = path.join(targetPath, ".cdaudio");
        const audioPath = resolveSafeChild(cdDir, fileName);
        if (!audioPath || !fs.existsSync(audioPath) || !fs.statSync(audioPath).isFile()) {
          sendJson(res, 404, { error: "CD-Audio track not found" });
          return;
        }
        streamFileWithRange(req, res, audioPath, inferAudioMime(fileName));
        return;
      }

      // GET /cdrom or /disk (with HTTP Range streaming)
      if ((action === "cdrom" || action === "disk") && (req.method === "GET" || req.method === "HEAD")) {
        if (fs.statSync(targetPath).isFile()) {
          streamFileWithRange(req, res, targetPath);
          return;
        }
        const relFile = (parsedUrl.searchParams.get("file") || "").replace(/^\/+/, "");
        const resolvedFile = path.resolve(targetPath, relFile);
        if (!relFile || !resolvedFile.startsWith(targetPath + path.sep) || !fs.existsSync(resolvedFile)) {
          sendJson(res, 404, { error: "Disk/CD-ROM file not found" });
          return;
        }
        streamFileWithRange(req, res, resolvedFile);
        return;
      }

      // GET /files-meta -> check whether any writable game/save file is newer than quick.v86state
      if (action === "files-meta" && req.method === "GET") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 200, { snapshotMtimeMs: null, newerFiles: [] });
          return;
        }
        const stateFile = path.join(targetPath, ".state", "quick.v86state");
        const snapshotMtimeMs = fs.existsSync(stateFile) ? fs.statSync(stateFile).mtimeMs : null;
        const newerFiles: string[] = [];
        if (snapshotMtimeMs !== null) {
          const allFiles = scanDirectoryFiles(targetPath);
          for (const f of allFiles) {
            const lower = f.relPath.toLowerCase();
            if (lower === "autorun.bat") continue;
            const ext = path.extname(lower);
            if (ext === ".iso") continue;
            if ((ext === ".img" || ext === ".vhd") && f.size > 4 * 1024 * 1024) continue;
            const st = fs.statSync(f.absPath);
            if (st.mtimeMs > snapshotMtimeMs + 2000) {
              newerFiles.push(f.relPath);
            }
          }
        }
        sendJson(res, 200, { snapshotMtimeMs, newerFiles });
        return;
      }

      // GET /bundle -> pack writable game folder files (excluding large .iso/.img) for FAT16 D:
      if (action === "bundle" && req.method === "GET") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 400, { error: "Not a directory" });
          return;
        }
        const allFiles = scanDirectoryFiles(targetPath);
        const files = allFiles.filter((f) => {
          const ext = path.extname(f.relPath).toLowerCase();
          if (ext === ".iso") return false;
          if ((ext === ".img" || ext === ".vhd") && f.size > 4 * 1024 * 1024) return false;
          return true;
        });

        let offset = 0;
        const manifestFiles = files.map((f) => {
          const entry = { path: f.relPath, offset, size: f.size };
          offset += f.size;
          return entry;
        });

        const headerJson = Buffer.from(JSON.stringify({ files: manifestFiles }), "utf8");
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32LE(headerJson.byteLength, 0);

        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Length", 4 + headerJson.byteLength + offset);
        res.setHeader("Cache-Control", "no-store");

        res.write(lenBuf);
        res.write(headerJson);
        for (const f of files) {
          res.write(fs.readFileSync(f.absPath));
        }
        res.end();
        return;
      }

      // PUT /files?path=... -> save synced game save file or cover.png back to local folder
      if (action === "files" && req.method === "PUT") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 400, { error: "Direct file sync requires a game directory" });
          return;
        }
        const relFilePath = (parsedUrl.searchParams.get("path") || "")
          .replace(/^\/+/, "")
          .replace(/\\/g, "/");

        if (
          !relFilePath ||
          relFilePath.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith(".")) ||
          relFilePath.toLowerCase() === "game.json"
        ) {
          sendJson(res, 400, { error: "Invalid file path" });
          return;
        }

        const resolvedDest = path.resolve(targetPath, relFilePath);
        if (!resolvedDest.startsWith(targetPath + path.sep)) {
          sendJson(res, 403, { error: "Forbidden path" });
          return;
        }

        const destDir = path.dirname(resolvedDest);
        fs.mkdirSync(destDir, { recursive: true });
        let finalDest = resolvedDest;
        const targetBaseUpper = path.basename(resolvedDest).toUpperCase();
        const existingMatch = fs
          .readdirSync(destDir)
          .find((name) => name.toUpperCase() === targetBaseUpper);
        if (existingMatch) {
          finalDest = path.join(destDir, existingMatch);
        }

        const actualRelPath = path.relative(targetPath, finalDest).replace(/\\/g, "/");
        const isCover = actualRelPath.toLowerCase() === "cover.png";

        if (!isCover) {
          const backupRoot = path.join(targetPath, ".backup");
          const createdListPath = path.join(backupRoot, ".created.json");
          const createdSet = new Set<string>(readJsonIfExists<string[]>(createdListPath) ?? []);

          if (fs.existsSync(finalDest)) {
            const backupFile = path.join(backupRoot, actualRelPath);
            if (!createdSet.has(actualRelPath) && !fs.existsSync(backupFile)) {
              fs.mkdirSync(path.dirname(backupFile), { recursive: true });
              fs.copyFileSync(finalDest, backupFile);
            }
          } else {
            fs.mkdirSync(backupRoot, { recursive: true });
            createdSet.add(actualRelPath);
            fs.writeFileSync(createdListPath, JSON.stringify([...createdSet], null, 2));
          }
        }

        const body = await readRequestBody(req);
        const tmpFile = `${finalDest}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpFile, body);
        fs.renameSync(tmpFile, finalDest);

        sendJson(res, 200, {
          ok: true,
          savedPath: formatDisplayPath(finalDest),
          relPath: actualRelPath,
          bytes: body.byteLength,
        });
        return;
      }

      // POST /reset -> restore original files from .backup
      if (action === "reset" && req.method === "POST") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 400, { error: "Not a directory" });
          return;
        }
        const backupRoot = path.join(targetPath, ".backup");
        if (fs.existsSync(backupRoot)) {
          const createdListPath = path.join(backupRoot, ".created.json");
          const createdFiles = readJsonIfExists<string[]>(createdListPath) ?? [];
          for (const rel of createdFiles) {
            const createdAbs = path.resolve(targetPath, rel);
            if (createdAbs.startsWith(targetPath + path.sep) && fs.existsSync(createdAbs)) {
              fs.unlinkSync(createdAbs);
            }
          }

          const backupFiles = scanDirectoryFiles(backupRoot);
          for (const bf of backupFiles) {
            const origAbs = path.resolve(targetPath, bf.relPath);
            if (origAbs.startsWith(targetPath + path.sep)) {
              fs.mkdirSync(path.dirname(origAbs), { recursive: true });
              fs.copyFileSync(bf.absPath, origAbs);
            }
          }

          fs.rmSync(backupRoot, { recursive: true, force: true });
        }
        // Also remove live save-state so next launch starts fresh from quick.v86state
        const liveSavePath = path.join(targetPath, ".state", "save.v86state.gz");
        if (fs.existsSync(liveSavePath)) {
          fs.unlinkSync(liveSavePath);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET / PUT / DELETE /save-state?slot=0..4 -> compact delta-gzipped live save snapshot
      if (action === "save-state") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 400, { error: "Save state requires a game directory" });
          return;
        }
        const rawSlot = Number(parsedUrl.searchParams.get("slot") || "0");
        const slot = Number.isInteger(rawSlot) && rawSlot >= 0 && rawSlot <= 9 ? rawSlot : 0;
        const fileName = slot === 0 ? "save.v86state.gz" : `slot-${slot}.v86state.gz`;
        const stateDir = path.join(targetPath, ".state");
        const savePath = path.join(stateDir, fileName);

        if (req.method === "GET") {
          if (!fs.existsSync(savePath)) {
            sendJson(res, 404, { error: "Save state not found" });
            return;
          }
          streamFileWithRange(req, res, savePath);
          return;
        }

        if (req.method === "PUT") {
          fs.mkdirSync(stateDir, { recursive: true });
          const body = await readRequestBody(req);
          const tmp = `${savePath}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, body);
          fs.renameSync(tmp, savePath);
          sendJson(res, 200, {
            ok: true,
            slot,
            bytes: body.byteLength,
            savedPath: formatDisplayPath(savePath),
          });
          return;
        }

        if (req.method === "DELETE") {
          if (fs.existsSync(savePath)) {
            fs.unlinkSync(savePath);
          }
          sendJson(res, 200, { ok: true, slot });
          return;
        }
      }

      // GET / PUT /save-slots -> snapshot slot manifest (.state/slots.json)
      if (action === "save-slots") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 400, { error: "Not a directory" });
          return;
        }
        const stateDir = path.join(targetPath, ".state");
        const manifestPath = path.join(stateDir, "slots.json");

        if (req.method === "GET") {
          const manifest = readJsonIfExists<Record<string, any>>(manifestPath) ?? {};
          // Reconcile against actual files on disk
          for (let s = 0; s <= 4; s++) {
            const fname = s === 0 ? "save.v86state.gz" : `slot-${s}.v86state.gz`;
            const fpath = path.join(stateDir, fname);
            if (fs.existsSync(fpath)) {
              const st = fs.statSync(fpath);
              if (!manifest[String(s)]) {
                manifest[String(s)] = { slot: s, savedAt: Math.round(st.mtimeMs), bytes: st.size };
              } else {
                manifest[String(s)].bytes = st.size;
              }
            } else {
              delete manifest[String(s)];
            }
          }
          sendJson(res, 200, manifest);
          return;
        }

        if (req.method === "PUT") {
          fs.mkdirSync(stateDir, { recursive: true });
          const body = await readRequestBody(req);
          const tmp = `${manifestPath}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, body);
          fs.renameSync(tmp, manifestPath);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      // GET / PUT / DELETE /state -> per-game quick VM snapshot (.state/quick.v86state)
      if (action === "state") {
        if (!fs.statSync(targetPath).isDirectory()) {
          sendJson(res, 400, { error: "Snapshot requires a game directory" });
          return;
        }
        const stateDir = path.join(targetPath, ".state");
        const statePath = path.join(stateDir, "quick.v86state");

        if (req.method === "GET") {
          if (!fs.existsSync(statePath)) {
            sendJson(res, 404, { error: "Snapshot not found" });
            return;
          }
          streamFileWithRange(req, res, statePath);
          return;
        }

        if (req.method === "PUT") {
          fs.mkdirSync(stateDir, { recursive: true });
          const body = await readRequestBody(req);
          const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, body);
          fs.renameSync(tmp, statePath);
          sendJson(res, 200, {
            ok: true,
            bytes: body.byteLength,
            savedPath: formatDisplayPath(statePath),
          });
          return;
        }

        if (req.method === "DELETE") {
          if (fs.existsSync(statePath)) {
            fs.unlinkSync(statePath);
          }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      sendJson(res, 404, { error: "Unknown game endpoint" });
    } catch (err) {
      console.error("[local-windows-plugin]", err);
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : "Internal server error",
      });
    }
  }

  return {
    name: "vite-plugin-local-windows",
    configureServer(server) {
      ensureDirs();
      server.middlewares.use(handleMiddleware);
    },
    configurePreviewServer(server) {
      ensureDirs();
      server.middlewares.use(handleMiddleware);
    },
  };
}
