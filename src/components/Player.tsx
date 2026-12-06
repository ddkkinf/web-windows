/* eslint-disable @typescript-eslint/no-explicit-any */
import fileDialog from "file-dialog";
import { saveAs } from "file-saver";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { V86, V86Options } from "v86";

const BOOT_ORDER_HDD_FIRST = 0x132;
const BOOT_ORDER_CD_FIRST = 0x123;
const BOOT_ORDER_FD_FIRST = 0x321;

const MOUSE_SENS_STORAGE_KEY = "web-windows:mouse-sensitivity";
const DEFAULT_MOUSE_SENSITIVITY = 0.4;
const MOUSE_SENS_PRESETS = [0.2, 0.35, 0.5, 0.75, 1.0] as const;

function loadSavedMouseSensitivity(): number {
  try {
    const raw = window.localStorage.getItem(MOUSE_SENS_STORAGE_KEY);
    const val = raw ? Number(raw) : NaN;
    if (Number.isFinite(val) && val >= 0.1 && val <= 2.0) return val;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_MOUSE_SENSITIVITY;
}

/**
 * Peek at a v86 state buffer header to extract exact RAM & VRAM sizes and whether hdb is present.
 * Ensures restoring a snapshot always matches the saved hardware config with zero mismatch errors.
 */
function inspectV86StateHeader(stateBuf: ArrayBuffer): {
  memorySize?: number;
  vgaMemorySize?: number;
  hasHdb?: boolean;
} {
  try {
    if (stateBuf.byteLength < 16) return {};
    const dv = new DataView(stateBuf);
    const infoLen = dv.getInt32(12, true);
    if (infoLen <= 0 || 16 + infoLen > stateBuf.byteLength) return {};
    const headerJson = new TextDecoder("utf-8").decode(new Uint8Array(stateBuf, 16, infoLen));
    const parsed = JSON.parse(headerJson) as { state?: any[] };
    const st = parsed?.state;
    if (!Array.isArray(st)) return {};
    const memorySize = typeof st[0] === "number" && st[0] >= 16 * 1024 * 1024 ? st[0] : undefined;
    const vgaMemorySize =
      Array.isArray(st[52]) && typeof st[52][0] === "number" && st[52][0] >= 256 * 1024
        ? st[52][0]
        : undefined;
    const hasHdb = Boolean(Array.isArray(st[85]?.[0]?.[1]) && st[85][0][1][28]);
    return { memorySize, vgaMemorySize, hasHdb };
  } catch {
    return {};
  }
}

import {
  LaunchSession,
  deleteLocalGameSaveState,
  fetchLocalGameBundle,
  formatBytes,
  loadLocalGameSaveState,
  loadLocalGameSlotsManifest,
  loadLocalGameSnapshot,
  loadLocalOsSnapshot,
  resetLocalWindowsFiles,
  saveLocalGameSaveState,
  saveLocalGameSlotsManifest,
  saveLocalOsSnapshot,
  uploadLocalWindowsFile,
} from "../config/catalog";
import {
  deleteBrowserGameSaveState,
  getBrowserGameCdromFile,
  getBrowserGameDirHandle,
  getBrowserGameStandaloneDiskFile,
  getBrowserOsFile,
  loadBrowserGameSaveState,
  loadBrowserGameSlotsManifest,
  loadBrowserGameSnapshot,
  loadBrowserOsSnapshot,
  readBrowserGameFolderFiles,
  resetBrowserGameFiles,
  saveBrowserGameSaveState,
  saveBrowserGameSlotsManifest,
  saveBrowserOsSnapshot,
  writeBrowserGameFile,
} from "../fs/browser-local-dir";
import {
  Fat16FileSignature,
  VirtualFileEntry,
  buildFat16BaselineFromBuffer,
  buildFat16BaselineFromEntries,
  buildFat16DiskImage,
  diffFat16BufferFast,
} from "../fs/fat16-image";
import { deleteIdbSnapshot, loadIdbSnapshot, saveIdbSnapshot } from "../fs/state-storage";
import {
  SnapshotSlotsManifest,
  extractBaseHdbFromV86State,
  packLiveSnapshot,
  unpackLiveSnapshot,
} from "../fs/v86-snapshot";
import {
  CODE_TO_XT_SCANCODE,
  buildComboScancodes,
  toScancodeBytes,
} from "../vm/scancodes";
import {
  VirtualCdAudioController,
  buildMinimalIso9660,
  createVirtualCdAudio,
} from "../vm/virtual-cdaudio";
import { downloadDriveFileBytes } from "../sources/google-drive/api";
import { ensureValidAccessToken } from "../sources/google-drive/auth";
import {
  DRIVE_ASYNC_DISK_CHUNK_SIZE,
  DriveDiskStreamMeta,
  deleteDriveGameSaveState,
  installDriveDiskXhrBridge,
  loadDriveGameSaveState,
  loadDriveGameSlotsManifest,
  loadDriveGameSnapshot,
  loadDriveOsSnapshot,
  readDriveGameFolderFiles,
  resetDriveGameFiles,
  resolveDriveCdAudioTrackUrl,
  saveDriveGameSaveState,
  saveDriveGameSlotsManifest,
  saveDriveOsSnapshot,
  writeDriveGameFile,
} from "../sources/google-drive-windows";

const SNAPSHOT_SLOTS = [0, 1, 2, 3, 4] as const;
const ACTIVE_SLOT_STORAGE_KEY = "web-windows:active-snapshot-slot";

function loadSavedActiveSlot(): number {
  try {
    const raw = window.localStorage.getItem(ACTIVE_SLOT_STORAGE_KEY);
    const val = raw !== null ? Number(raw) : NaN;
    if (Number.isInteger(val) && val >= 0 && val <= 4) return val;
  } catch {
    // ignore
  }
  return 1; // Default hotkey slot = Slot 1 (keeps Slot 0 dedicated to auto-saves)
}

function formatSlotName(slot: number): string {
  return slot === 0 ? "자동 슬롯" : `슬롯 ${slot}`;
}

function formatSlotShortBadge(slot: number): string {
  return slot === 0 ? "A" : String(slot);
}

function formatSlotDate(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function captureSlotThumbnail(canvas: HTMLCanvasElement | null): string | undefined {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return undefined;
  try {
    const tmp = document.createElement("canvas");
    tmp.width = 160;
    tmp.height = 120;
    const ctx = tmp.getContext("2d");
    if (!ctx) return undefined;
    ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
    return tmp.toDataURL("image/jpeg", 0.65);
  } catch {
    return undefined;
  }
}

const GAME_EXIT_COM1_TOKEN = "__WEBWIN_GAME_EXIT__";

/**
 * Upgrade an existing AUTORUN.BAT (or generate a new one) so Windows 98 waits for the game
 * process to finish (`START.EXE /W`) and then signals the host via both `D:\.__EXIT__` and `COM1`.
 */
function buildExitAwareAutorunBat(gameEntry?: string, existingBatBytes?: Uint8Array): Uint8Array | null {
  if (existingBatBytes) {
    const raw = new TextDecoder("latin1").decode(existingBatBytes);
    if (raw.includes(GAME_EXIT_COM1_TOKEN) || raw.includes(".__EXIT__")) {
      return existingBatBytes;
    }
    const upgraded = raw.replace(
      /(START(?:\.EXE)?)\s+(?!\/W\b|\/WAIT\b)/gi,
      "$1 /W ",
    );
    const trimmed = upgraded.replace(/\s+$/, "");
    const appended = `${trimmed}\r\necho 1 > D:\\.__EXIT__\r\necho ${GAME_EXIT_COM1_TOKEN} > COM1\r\n`;
    return new TextEncoder().encode(appended);
  }

  if (!gameEntry) return null;
  const normEntry = gameEntry.replace(/\\/g, "/").replace(/^\/+/, "");
  const slashIdx = normEntry.lastIndexOf("/");
  const subDir = slashIdx > 0 ? normEntry.slice(0, slashIdx).replace(/\//g, "\\") : "";
  const exeFile = slashIdx > 0 ? normEntry.slice(slashIdx + 1) : normEntry;
  const batLines = [
    "@echo off",
    "echo REGEDIT4>C:\\WINDOWS\\TEMP\\WW_ND.REG",
    "echo [HKEY_LOCAL_MACHINE\\System\\CurrentControlSet\\Control\\FileSystem]>>C:\\WINDOWS\\TEMP\\WW_ND.REG",
    'echo "DisableLowDiskSpaceBroadcast"=dword:ffffffff>>C:\\WINDOWS\\TEMP\\WW_ND.REG',
    "echo [HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer]>>C:\\WINDOWS\\TEMP\\WW_ND.REG",
    'echo "NoLowDiskSpaceChecks"=dword:00000001>>C:\\WINDOWS\\TEMP\\WW_ND.REG',
    "echo [HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Applets\\Check Drive]>>C:\\WINDOWS\\TEMP\\WW_ND.REG",
    'echo "Notify"=dword:00000000>>C:\\WINDOWS\\TEMP\\WW_ND.REG',
    "regedit /s C:\\WINDOWS\\TEMP\\WW_ND.REG",
    "D:",
    subDir ? `cd \\${subDir}` : "cd \\",
    `C:\\WINDOWS\\COMMAND\\START.EXE /W ${exeFile}`,
    "echo 1 > D:\\.__EXIT__",
    `echo ${GAME_EXIT_COM1_TOKEN} > COM1`,
    "",
  ];
  return new TextEncoder().encode(batLines.join("\r\n"));
}

/**
 * Detect whether the VGA canvas is showing the bare Windows 98 desktop, which indicates
 * the fullscreen/640x480 game window has exited.
 * Recognizes both:
 *  1) Classic Windows 98 `1STBOOT.BMP` 1x1 pixel checkerboard of pure (0,0,255) and (0,0,0)
 *  2) Classic solid Windows 95/98 teal desktop (0,128,128)
 * Checks both overall screen (>=75%) and the right 70% where no desktop icons sit (>=90%),
 * eliminating false positives on ocean/water game maps or black loading screens.
 */
function isCanvasShowingWin98Desktop(canvas: HTMLCanvasElement | null): boolean {
  if (!canvas || canvas.width < 320 || canvas.height < 200) return false;
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return false;
    const w = canvas.width;
    const h = canvas.height;
    const cols = 32;
    const rows = 24;
    const data = ctx.getImageData(0, 0, w, h).data;
    let totalSamples = 0;
    let totalTeal = 0;
    let totalChecker = 0;
    let rightSamples = 0;
    let rightTeal = 0;
    let rightChecker = 0;

    const isPureBlack = (i: number) => data[i] <= 6 && data[i + 1] <= 6 && data[i + 2] <= 6;
    const isPureBlue = (i: number) => data[i] <= 6 && data[i + 1] <= 6 && data[i + 2] >= 245;

    for (let r = 0; r < rows; r++) {
      const y = Math.min(h - 1, Math.floor(((r + 0.5) / rows) * h));
      for (let c = 0; c < cols; c++) {
        const x = Math.min(w - 2, Math.floor(((c + 0.5) / cols) * w));
        const idx = (y * w + x) * 4;
        const nextIdx = idx + 4;
        const rv = data[idx];
        const gv = data[idx + 1];
        const bv = data[idx + 2];
        const isTeal = rv <= 6 && Math.abs(gv - 128) <= 8 && Math.abs(bv - 128) <= 8;
        const isChecker =
          (isPureBlack(idx) && isPureBlue(nextIdx)) || (isPureBlue(idx) && isPureBlack(nextIdx));

        totalSamples++;
        if (isTeal) totalTeal++;
        if (isChecker) totalChecker++;
        if (x >= w * 0.3) {
          rightSamples++;
          if (isTeal) rightTeal++;
          if (isChecker) rightChecker++;
        }
      }
    }

    if (totalSamples === 0 || rightSamples === 0) return false;
    const matchedTeal = totalTeal / totalSamples >= 0.78 && rightTeal / rightSamples >= 0.92;
    const matchedChecker =
      totalChecker / totalSamples >= 0.75 && rightChecker / rightSamples >= 0.9;
    return matchedTeal || matchedChecker;
  } catch {
    return false;
  }
}

/**
 * True when >=92% of sampled canvas pixels are near-black (e.g. Win98 pre-desktop hourglass screen).
 */
function isCanvasMostlyBlack(canvas: HTMLCanvasElement | null): boolean {
  if (!canvas || canvas.width < 320 || canvas.height < 200) return true;
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return true;
    const w = canvas.width;
    const h = canvas.height;
    const data = ctx.getImageData(0, 0, w, h).data;
    let total = 0;
    let black = 0;
    for (let r = 0; r < 16; r++) {
      const y = Math.min(h - 1, Math.floor(((r + 0.5) / 16) * h));
      for (let c = 0; c < 16; c++) {
        const x = Math.min(w - 1, Math.floor(((c + 0.5) / 16) * w));
        const idx = (y * w + x) * 4;
        total++;
        if (data[idx] <= 8 && data[idx + 1] <= 8 && data[idx + 2] <= 8) black++;
      }
    }
    return total > 0 && black / total >= 0.92;
  } catch {
    return true;
  }
}

export interface PlayerProps {
  session: LaunchSession;
  onExit: () => void;
}

type BootPhase = "preparing" | "booting" | "running" | "error";

export function Player({ session, onExit }: PlayerProps) {
  const { game, osImage, ramMb, vgaRamMb, restoreSnapshot, snapshotKind } = session;

  const screenContainerRef = useRef<HTMLDivElement>(null);
  const screenWrapRef = useRef<HTMLDivElement>(null);
  const emulatorRef = useRef<V86 | null>(null);
  const hdbBufferRef = useRef<ArrayBuffer | null>(null);
  const virtualCdAudioRef = useRef<VirtualCdAudioController | null>(null);
  const virtualCdIsoRef = useRef<ArrayBuffer | null>(null);
  const driveDiskCleanupRef = useRef<(() => void) | null>(null);
  const baseHdbRef = useRef<Uint8Array | null>(null);
  const baselineFilesRef = useRef<Map<string, Fat16FileSignature>>(new Map());
  const baselineReadyRef = useRef<boolean>(false);
  const hasDDriveRef = useRef<boolean>(false);
  const emuRunningRef = useRef<boolean>(false);
  const syncInFlightRef = useRef<Promise<number> | null>(null);
  const snapshotInFlightRef = useRef<Promise<boolean> | null>(null);
  const autoSyncTimerRef = useRef<number | null>(null);
  const lastIdeWriteAtRef = useRef<number>(0);
  const autoExitCancelledRef = useRef<boolean>(false);
  const autoExitStartedRef = useRef<boolean>(false);
  const autoExitTimerRef = useRef<number | null>(null);
  const isPausedRef = useRef<boolean>(false);
  const toastTimerRef = useRef<number | null>(null);
  const diskLedTimerRef = useRef<number | null>(null);

  const [bootPhase, setBootPhase] = useState<BootPhase>("preparing");
  const [statusMessage, setStatusMessage] = useState<string>("가상 머신 초기화 준비 중...");
  const [progressPct, setProgressPct] = useState<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [autoExitBanner, setAutoExitBanner] = useState<string | null>(null);
  const [driveStreamBadge, setDriveStreamBadge] = useState<string | null>(null);
  const driveStreamIdleTimerRef = useRef<number | null>(null);

  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const [slotsOpen, setSlotsOpen] = useState<boolean>(false);
  const [activeSlot, setActiveSlot] = useState<number>(loadSavedActiveSlot);
  const activeSlotRef = useRef<number>(activeSlot);
  const [slotsManifest, setSlotsManifest] = useState<SnapshotSlotsManifest>({});
  const slotsManifestRef = useRef<SnapshotSlotsManifest>({});
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [isMuted, setIsMuted] = useState<boolean>(false);
  const isMutedRef = useRef<boolean>(false);
  const [isPointerLocked, setIsPointerLocked] = useState<boolean>(false);
  const [mouseSensitivity, setMouseSensitivity] = useState<number>(loadSavedMouseSensitivity);
  const mouseSensitivityRef = useRef<number>(mouseSensitivity);
  const [pixelated, setPixelated] = useState<boolean>(false);
  const [diskActive, setDiskActive] = useState<boolean>(false);
  const [vmResolution, setVmResolution] = useState<{ w: number; h: number }>({ w: 640, h: 480 });
  const vmResolutionRef = useRef<{ w: number; h: number }>({ w: 640, h: 480 });
  const [mountedCdromName, setMountedCdromName] = useState<string | null>(
    game?.cdromFile ||
      game?.customCdromFile?.name ||
      (game?.cdAudioTracks?.length ? `CD-Audio (${game.cdAudioTracks.length}곡)` : null),
  );
  const [playingBgmTrack, setPlayingBgmTrack] = useState<{ track: number; fileName: string } | null>(
    null,
  );
  const [hasDDrive, setHasDDrive] = useState<boolean>(false);
  const [showHintBanner, setShowHintBanner] = useState<boolean>(Boolean(game && !restoreSnapshot));
  const [isBusyAction, setIsBusyAction] = useState<boolean>(false);
  const [toast, setToast] = useState<{ active: boolean; text: string }>({
    active: false,
    text: "",
  });

  const displayTitle = game ? game.title : osImage?.name || "Windows 데스크톱";
  const isGoogleDriveSession =
    game?.sourceType === "google-drive" || osImage?.sourceType === "google-drive";

  const showToast = useCallback((text: string, durationMs = 2600) => {
    setToast({ active: true, text });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToast((prev) => ({ ...prev, active: false }));
    }, durationMs);
  }, []);

  /**
   * Read the live D: (hdb) ArrayBuffer from v86's IDE controller (handles post-restore_state too)
   */
  const getLiveHdbBuffer = useCallback((): ArrayBuffer | null => {
    const emu: any = emulatorRef.current;
    const ideBuf = emu?.v86?.cpu?.devices?.ide?.primary?.slave?.buffer?.buffer;
    if (ideBuf instanceof ArrayBuffer) {
      return ideBuf;
    }
    return hdbBufferRef.current;
  }, []);

  /**
   * Fit v86 VGA canvas / text screen cleanly inside the available viewport
   */
  const fitScreen = useCallback((targetW?: number, targetH?: number) => {
    const wrap = screenWrapRef.current;
    const container = screenContainerRef.current;
    if (!wrap || !container) return;

    const canvas = container.querySelector("canvas") as HTMLCanvasElement | null;
    const w = targetW || (canvas && canvas.width > 0 ? canvas.width : vmResolutionRef.current.w) || 640;
    const h = targetH || (canvas && canvas.height > 0 ? canvas.height : vmResolutionRef.current.h) || 480;

    const availW = wrap.clientWidth;
    const availH = wrap.clientHeight;
    if (availW <= 0 || availH <= 0) return;

    // 4:3 correction for classic 640x400 / 720x400 VGA text modes
    const aspect = w === 720 && h === 400 ? 4 / 3 : w / h;
    let drawW = availW;
    let drawH = drawW / aspect;
    if (drawH > availH) {
      drawH = availH;
      drawW = drawH * aspect;
    }

    container.style.setProperty("--vm-screen-width", `${Math.floor(drawW)}px`);
    container.style.setProperty("--vm-screen-height", `${Math.floor(drawH)}px`);
  }, []);

  useEffect(() => {
    fitScreen();
    const onResize = () => fitScreen();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fitScreen]);

  // Track pointer lock changes
  useEffect(() => {
    const onPlChange = () => {
      setIsPointerLocked(Boolean(document.pointerLockElement));
    };
    document.addEventListener("pointerlockchange", onPlChange);
    return () => document.removeEventListener("pointerlockchange", onPlChange);
  }, []);

  // Automatically unlock/resume Web Audio on any user gesture (handles Chrome/Safari autoplay policy
  // even after async snapshot fetches or while Pointer Lock is already active)
  useEffect(() => {
    const unlockAudio = () => {
      if (isMutedRef.current) return;
      const emu: any = emulatorRef.current;
      const audioCtx: AudioContext | undefined = emu?.speaker_adapter?.audio_context;
      if (audioCtx && audioCtx.state !== "running") {
        audioCtx.resume().catch(() => {});
      }
      virtualCdAudioRef.current?.unlock();
    };
    window.addEventListener("pointerdown", unlockAudio, true);
    window.addEventListener("mousedown", unlockAudio, true);
    window.addEventListener("keydown", unlockAudio, true);
    window.addEventListener("touchstart", unlockAudio, true);
    return () => {
      window.removeEventListener("pointerdown", unlockAudio, true);
      window.removeEventListener("mousedown", unlockAudio, true);
      window.removeEventListener("keydown", unlockAudio, true);
      window.removeEventListener("touchstart", unlockAudio, true);
    };
  }, []);

  // Korean IME defense: v86 drops keydown/keyup when e.keyCode === 229 or e.key === "Process"
  useEffect(() => {
    const pressedImeCodes = new Set<string>();

    const onKeyDown = (e: KeyboardEvent) => {
      const emu = emulatorRef.current;
      if (!emu || !emu.is_running()) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;

      const isIme = e.keyCode === 229 || e.key === "Process" || e.key === "Unidentified";
      if (!isIme || !e.code) return;

      const sc = CODE_TO_XT_SCANCODE[e.code];
      if (sc === undefined) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      pressedImeCodes.add(e.code);
      emu.keyboard_send_scancodes(toScancodeBytes(sc, true));
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const emu = emulatorRef.current;
      if (!emu) return;
      if (!e.code || !pressedImeCodes.has(e.code)) return;

      const sc = CODE_TO_XT_SCANCODE[e.code];
      pressedImeCodes.delete(e.code);
      if (sc === undefined) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      emu.keyboard_send_scancodes(toScancodeBytes(sc, false));
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, []);

  const syncSavesRef = useRef<
    (opts?: { silentIfNoChange?: boolean; isAuto?: boolean; skipSnapshot?: boolean }) => Promise<number>
  >(async () => 0);
  const beginAutoExitRef = useRef<(reason: "process" | "desktop" | "shutdown") => void>(() => {});

  // Main v86 Boot Effect
  useEffect(() => {
    let cancelled = false;
    let instance: V86 | null = null;

    const boot = async () => {
      try {
        setBootPhase("preparing");
        setErrorMessage(null);
        setProgressPct(5);

        const container = screenContainerRef.current;
        if (!container) {
          throw new Error("가상 머신 화면 컨테이너를 초기화할 수 없습니다.");
        }

        const driveDiskMeta = new Map<string, DriveDiskStreamMeta>();
        if (game?.sourceType === "google-drive" || osImage?.sourceType === "google-drive") {
          setStatusMessage("☁️ Google Drive 인증 토큰 확인 중...");
          await ensureValidAccessToken(15 * 60_000);
          if (cancelled) return;
        }

        const options: V86Options = {
          wasm_path: "./static/v86/v86.wasm",
          memory_size: ramMb * 1024 * 1024,
          vga_memory_size: vgaRamMb * 1024 * 1024,
          screen_container: container,
          bios: { url: "./static/v86/seabios.bin" },
          vga_bios: { url: "./static/v86/vgabios.bin" },
          autostart: true,
          acpi: false,
          fastboot: true,
          boot_order: BOOT_ORDER_HDD_FIRST,
        };

        // 1. Primary Boot Drive (hda / cdrom / fda)
        if (game?.bootMode === "standalone-hda") {
          setStatusMessage(`단독 VM 디스크 준비 중: ${game.standaloneDiskFile || game.title}`);
          if (game.customDiskFile) {
            options.hda = { buffer: game.customDiskFile as unknown as ArrayBuffer, async: true } as any;
          } else if (game.sourceType === "browser-dir") {
            const diskFile = await getBrowserGameStandaloneDiskFile(game.id);
            if (!diskFile) throw new Error("단독 VM 디스크 파일을 찾을 수 없습니다.");
            options.hda = { buffer: diskFile as unknown as ArrayBuffer, async: true } as any;
          } else if (
            game.sourceType === "google-drive" &&
            game.standaloneDiskDriveFileId &&
            game.standaloneDiskSize
          ) {
            driveDiskMeta.set(game.standaloneDiskDriveFileId, {
              versionTag:
                game.standaloneDiskDriveMd5 || game.standaloneDiskDriveModifiedTime || "v1",
              size: game.standaloneDiskSize,
              chunkSize: DRIVE_ASYNC_DISK_CHUNK_SIZE,
            });
            options.hda = {
              url: `gdrive-disk://${game.standaloneDiskDriveFileId}`,
              async: true,
              size: game.standaloneDiskSize,
              fixed_chunk_size: DRIVE_ASYNC_DISK_CHUNK_SIZE,
            } as any;
          } else if (game.standaloneDiskUrl && game.standaloneDiskSize) {
            options.hda = {
              url: game.standaloneDiskUrl,
              async: true,
              size: game.standaloneDiskSize,
            };
          } else {
            throw new Error("단독 VM 디스크 경로가 올바르지 않습니다.");
          }
        } else {
          if (!osImage) {
            throw new Error(
              "구동할 Windows OS 이미지가 선택되지 않았습니다. _os 폴더에 win98.img 또는 win95.img를 추가해 주세요.",
            );
          }

          setStatusMessage(`OS 디스크 마운트 준비 중: ${osImage.fileName}`);
          let osV86Image: any;
          if (osImage.file) {
            osV86Image = {
              buffer: osImage.file,
              async: osImage.kind !== "fda" && osImage.size > 16 * 1024 * 1024,
            };
          } else if (osImage.sourceType === "browser-dir") {
            const osFile = await getBrowserOsFile(osImage.id);
            if (!osFile) throw new Error(`OS 이미지(${osImage.fileName})를 읽을 수 없습니다.`);
            osV86Image = {
              buffer: osFile,
              async: osImage.kind !== "fda" && osFile.size > 16 * 1024 * 1024,
            };
          } else if (osImage.sourceType === "google-drive" && osImage.driveFileId) {
            if (osImage.kind === "fda") {
              const fdaBytes = await downloadDriveFileBytes(osImage.driveFileId);
              osV86Image = { buffer: fdaBytes.buffer };
            } else {
              driveDiskMeta.set(osImage.driveFileId, {
                versionTag: osImage.driveMd5 || osImage.driveModifiedTime || "v1",
                size: osImage.size,
                chunkSize: DRIVE_ASYNC_DISK_CHUNK_SIZE,
              });
              osV86Image = {
                url: `gdrive-disk://${osImage.driveFileId}`,
                async: true,
                size: osImage.size,
                fixed_chunk_size: DRIVE_ASYNC_DISK_CHUNK_SIZE,
              };
            }
          } else if (osImage.url) {
            osV86Image =
              osImage.kind === "fda"
                ? { url: osImage.url, async: false }
                : { url: osImage.url, async: true, size: osImage.size };
          }

          if (osImage.kind === "cdrom") {
            options.cdrom = osV86Image;
            options.boot_order = BOOT_ORDER_CD_FIRST;
          } else if (osImage.kind === "fda") {
            options.fda = osV86Image;
            options.boot_order = BOOT_ORDER_FD_FIRST;
          } else {
            options.hda = osV86Image;
            options.boot_order = BOOT_ORDER_HDD_FIRST;
          }
        }

        if (cancelled) return;
        setProgressPct(25);

        // 2. Snapshot-first fast boot (~0.5–1.5s always, never forces a 37s Win98 cold boot!):
        //    - First checks for compact delta-gzipped live save-state (`.state/save.v86state.gz`).
        //    - Falls back to clean initial title-screen snapshot (`.state/quick.v86state`).
        //    - Keeps `baseHdbRef` from `quick.v86state` so every subsequent save is a tiny delta (~14–23MB).
        let restoredGameSnapshot = false;
        let snapshotHasHdb = false;
        let restoredFromSlot: number | null = null;

        if (restoreSnapshot) {
          setStatusMessage("⚡ 저장된 스냅샷 불러오는 중...");
          setProgressPct(45);
          try {
            let stateBuf: ArrayBuffer | null = null;
            if (snapshotKind === "game" && game) {
              const loadBaseQuickSnapshot = async (): Promise<ArrayBuffer | null> => {
                if (game.sourceType === "local-dir") {
                  return loadLocalGameSnapshot(game.id);
                }
                if (game.sourceType === "browser-dir") {
                  return loadBrowserGameSnapshot(game.id);
                }
                if (game.sourceType === "google-drive") {
                  return loadDriveGameSnapshot(game, (loaded, total) => {
                    if (total > 0) {
                      const pct = Math.min(100, Math.round((loaded / total) * 100));
                      setProgressPct(35 + Math.round((loaded / total) * 35));
                      setStatusMessage(
                        `☁️ Google Drive 기본 스냅샷 불러오는 중... (${formatBytes(loaded)} / ${formatBytes(total)}, ${pct}%)`,
                      );
                    }
                  });
                }
                return loadIdbSnapshot(`game:${game.id}`);
              };

              // Load slot manifest so we can populate the Slots panel and resume the most recently saved slot
              let manifest: SnapshotSlotsManifest = {};
              if (game.sourceType === "local-dir") {
                manifest = await loadLocalGameSlotsManifest(game.id);
              } else if (game.sourceType === "browser-dir") {
                manifest = await loadBrowserGameSlotsManifest(game.id);
              } else if (game.sourceType === "google-drive") {
                setStatusMessage("☁️ Google Drive 스냅샷 슬롯 확인 중...");
                manifest = await loadDriveGameSlotsManifest(game);
              }
              if (cancelled) return;
              slotsManifestRef.current = manifest;
              setSlotsManifest(manifest);

              // Pick the most recently saved slot across 0..4 (or try slot 0 as legacy fallback)
              const sortedSlots = Object.values(manifest)
                .filter((m) => m && typeof m.slot === "number")
                .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
              const preferredSlot = sortedSlots.length > 0 ? sortedSlots[0].slot : 0;

              let packedSaveBuf: ArrayBuffer | null = null;
              if (game.sourceType === "local-dir") {
                packedSaveBuf = await loadLocalGameSaveState(game.id, preferredSlot);
              } else if (game.sourceType === "browser-dir") {
                packedSaveBuf = await loadBrowserGameSaveState(game.id, preferredSlot);
              } else if (game.sourceType === "google-drive") {
                if (sortedSlots.length > 0 || preferredSlot === 0) {
                  packedSaveBuf = await loadDriveGameSaveState(
                    game,
                    (loaded, total) => {
                      if (total > 0) {
                        const pct = Math.min(100, Math.round((loaded / total) * 100));
                        setProgressPct(35 + Math.round((loaded / total) * 35));
                        setStatusMessage(
                          `☁️ Google Drive ${formatSlotName(preferredSlot)} 다운로드 중... (${formatBytes(loaded)} / ${formatBytes(total)}, ${pct}%)`,
                        );
                      }
                    },
                    preferredSlot,
                  );
                }
              } else {
                packedSaveBuf = await loadIdbSnapshot(`game-save:${game.id}:${preferredSlot}`);
              }

              if (cancelled) return;

              if (packedSaveBuf && packedSaveBuf.byteLength > 0) {
                setStatusMessage(`⚡ ${formatSlotName(preferredSlot)} 압축 해제 중...`);
                try {
                  stateBuf = await unpackLiveSnapshot(packedSaveBuf, async () => {
                    if (baseHdbRef.current) return baseHdbRef.current;
                    const baseBuf = await loadBaseQuickSnapshot();
                    if (!baseBuf) return null;
                    const extracted = extractBaseHdbFromV86State(baseBuf);
                    baseHdbRef.current = extracted;
                    return extracted;
                  });
                  restoredFromSlot = preferredSlot;
                } catch (unpackErr) {
                  console.warn("Live save-state unpack failed, falling back to quick.v86state:", unpackErr);
                  stateBuf = null;
                }
              }

              if (!stateBuf) {
                const baseBuf = await loadBaseQuickSnapshot();
                if (baseBuf && baseBuf.byteLength > 0) {
                  baseHdbRef.current = extractBaseHdbFromV86State(baseBuf);
                  stateBuf = baseBuf;
                }
              }
            } else if (snapshotKind === "os" && osImage) {
              if (osImage.sourceType === "local-server") {
                stateBuf = await loadLocalOsSnapshot(osImage.fileName);
              } else if (osImage.sourceType === "browser-dir") {
                stateBuf = await loadBrowserOsSnapshot(osImage.fileName);
              } else if (osImage.sourceType === "google-drive") {
                stateBuf = await loadDriveOsSnapshot(osImage, (loaded, total) => {
                  if (total > 0) {
                    const pct = Math.min(100, Math.round((loaded / total) * 100));
                    setProgressPct(35 + Math.round((loaded / total) * 35));
                    setStatusMessage(
                      `☁️ Google Drive OS 스냅샷 다운로드 중... (${formatBytes(loaded)} / ${formatBytes(total)}, ${pct}%)`,
                    );
                  }
                });
              } else {
                stateBuf = await loadIdbSnapshot(`os:${osImage.fileName}`);
              }
            }

            if (cancelled) return;

            if (stateBuf && stateBuf.byteLength > 0) {
              const meta = inspectV86StateHeader(stateBuf);
              if (meta.memorySize) options.memory_size = meta.memorySize;
              if (meta.vgaMemorySize) options.vga_memory_size = meta.vgaMemorySize;
              options.initial_state = { buffer: stateBuf };

              if (snapshotKind === "game" && game && meta.hasHdb) {
                // Placeholder SyncBuffer so v86 instantiates ide.primary.slave;
                // restore_state() immediately swaps in the full saved D: FAT16 buffer.
                const placeholder = new ArrayBuffer(512);
                hdbBufferRef.current = placeholder;
                options.hdb = { buffer: placeholder };
                hasDDriveRef.current = true;
                setHasDDrive(true);
                restoredGameSnapshot = true;
                snapshotHasHdb = true;
              }
            }
          } catch (snapErr) {
            console.warn("Snapshot load failed, falling back to cold boot:", snapErr);
            showToast("스냅샷 불러오기 실패 — 일반 부팅으로 전환합니다.");
          }
        }

        if (cancelled) return;

        // 3. Pack local game folder into writable FAT16 D: (hdb) when not restored from snapshot
        if (!restoredGameSnapshot && game && game.bootMode === "os-plus-hdb" && game.hasFolderFiles) {
          setStatusMessage(`게임 폴더를 D: 가상 하드디스크로 패킹하는 중...`);
          let entries: VirtualFileEntry[] = [];
          if (game.sourceType === "browser-dir") {
            entries = await readBrowserGameFolderFiles(game.id, (loaded, total) => {
              if (total > 0) {
                setProgressPct(25 + Math.round((loaded / total) * 35));
              }
            });
          } else if (game.sourceType === "google-drive") {
            entries = await readDriveGameFolderFiles(game, (done, total, currentFile) => {
              if (total > 0) {
                setProgressPct(25 + Math.round((done / total) * 35));
                setStatusMessage(
                  `☁️ Google Drive 게임 파일 동기화 중... (${done}/${total}${currentFile ? ` · ${currentFile}` : ""})`,
                );
              }
            });
          } else if (game.bundleUrl) {
            entries = await fetchLocalGameBundle(game.bundleUrl, (loaded, total) => {
              if (total > 0) {
                setProgressPct(25 + Math.round((loaded / total) * 35));
              }
            });
          }

          if (cancelled) return;

          if (entries.length > 0) {
            const existingAutorunIdx = entries.findIndex(
              (e) => e.relPath.toUpperCase() === "AUTORUN.BAT",
            );
            const diskEntries: VirtualFileEntry[] = [...entries];
            const exitAwareBat = buildExitAwareAutorunBat(
              game.entry,
              existingAutorunIdx >= 0 ? entries[existingAutorunIdx].data : undefined,
            );
            if (exitAwareBat) {
              if (existingAutorunIdx >= 0) {
                diskEntries[existingAutorunIdx] = {
                  relPath: entries[existingAutorunIdx].relPath,
                  data: exitAwareBat,
                };
              } else {
                diskEntries.push({ relPath: "AUTORUN.BAT", data: exitAwareBat });
              }
            }

            const hdbBuffer = buildFat16DiskImage(diskEntries, {
              volumeLabel: game.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 11) || "WINGAME",
              extraFreeBytes: 32 * 1024 * 1024,
            });
            baselineFilesRef.current = buildFat16BaselineFromEntries(entries, hdbBuffer);
            baselineReadyRef.current = true;
            hdbBufferRef.current = hdbBuffer;
            options.hdb = { buffer: hdbBuffer };
            hasDDriveRef.current = true;
            setHasDDrive(true);
          }
        }

        if (cancelled) return;
        setProgressPct(75);

        // 4. Mount game CD-ROM (.iso) or Virtual CD-Audio disc on E: if present
        let cdAudioCtrl: VirtualCdAudioController | null = null;
        let virtualCdIso: ArrayBuffer | null = null;

        if (game && !options.cdrom) {
          if (game.customCdromFile) {
            options.cdrom = {
              buffer: game.customCdromFile as unknown as ArrayBuffer,
              async: true,
            } as any;
            setMountedCdromName(game.customCdromFile.name);
          } else if (game.sourceType === "browser-dir" && game.cdromFile) {
            const cdFile = await getBrowserGameCdromFile(game.id);
            if (cdFile) {
              options.cdrom = { buffer: cdFile as unknown as ArrayBuffer, async: true } as any;
              setMountedCdromName(game.cdromFile);
            }
          } else if (
            game.sourceType === "google-drive" &&
            game.cdromDriveFileId &&
            game.cdromSize
          ) {
            driveDiskMeta.set(game.cdromDriveFileId, {
              versionTag: game.cdromDriveMd5 || game.cdromDriveModifiedTime || "v1",
              size: game.cdromSize,
              chunkSize: DRIVE_ASYNC_DISK_CHUNK_SIZE,
            });
            options.cdrom = {
              url: `gdrive-disk://${game.cdromDriveFileId}`,
              async: true,
              size: game.cdromSize,
              fixed_chunk_size: DRIVE_ASYNC_DISK_CHUNK_SIZE,
            } as any;
            setMountedCdromName(game.cdromFile || "GAME.ISO");
          } else if (game.cdromUrl && game.cdromSize) {
            options.cdrom = {
              url: game.cdromUrl,
              async: true,
              size: game.cdromSize,
            };
            setMountedCdromName(game.cdromFile || "GAME.ISO");
          } else if (game.cdAudioTracks && game.cdAudioTracks.length > 0) {
            virtualCdIso = buildMinimalIso9660(game.cdAudioVolumeLabel || game.id.toUpperCase());
            virtualCdIsoRef.current = virtualCdIso;
            options.cdrom = { buffer: virtualCdIso };
            setMountedCdromName(`CD-Audio (${game.cdAudioTracks.length}곡)`);
          }
        }

        if (game?.cdAudioTracks && game.cdAudioTracks.length > 0) {
          cdAudioCtrl = createVirtualCdAudio(game.cdAudioTracks, {
            initialMuted: isMutedRef.current,
            onTrackChange: (track) => {
              if (!cancelled) setPlayingBgmTrack(track);
            },
            resolveTrackUrl:
              game.sourceType === "google-drive"
                ? (track) => resolveDriveCdAudioTrackUrl(game.id, track)
                : undefined,
          });
          virtualCdAudioRef.current = cdAudioCtrl;
          (window as any).__webWindowsCdAudio = cdAudioCtrl;
        }

        if (cancelled) return;
        setBootPhase("booting");
        setStatusMessage(
          options.initial_state
            ? "⚡ 스냅샷 상태 즉시 복원 중..."
            : "x86 WebAssembly CPU 및 BIOS 초기화 중...",
        );
        setProgressPct(85);

        // Install Google Drive HTTP Range XHR bridge BEFORE `new V86(options)` so v86's pre-init
        // `hda.get_and_cache(0, 512)` on cold/fresh-save boots resolves immediately instead of hanging.
        if (driveDiskMeta.size > 0) {
          driveDiskCleanupRef.current = installDriveDiskXhrBridge(driveDiskMeta, (activity) => {
            if (cancelled) return;
            if (driveStreamIdleTimerRef.current) {
              window.clearTimeout(driveStreamIdleTimerRef.current);
              driveStreamIdleTimerRef.current = null;
            }
            if (activity.activeRequests > 0 || activity.totalBytesDownloaded > 0) {
              setDriveStreamBadge(
                `☁️ Drive 디스크 로딩 중... (${formatBytes(activity.totalBytesDownloaded)})`,
              );
              if (activity.activeRequests === 0) {
                driveStreamIdleTimerRef.current = window.setTimeout(() => {
                  if (!cancelled) setDriveStreamBadge(null);
                }, 1200);
              }
            }
          });
        }

        instance = new V86(options);
        emulatorRef.current = instance;
        if (import.meta.env.DEV) {
          (window as any).__webWindowsEmu = instance;
        }

        // Scale relative PS/2 mouse deltas with sub-pixel accumulation so Windows 98 cursor
        // speed feels natural on macOS trackpads and high-DPI mice.
        const emuBus: any = (instance as any).bus;
        if (emuBus && typeof emuBus.send === "function") {
          const origSend = emuBus.send.bind(emuBus);
          let remX = 0;
          let remY = 0;
          emuBus.send = (name: string, value: any, ...rest: any[]) => {
            if (name === "mouse-delta" && Array.isArray(value) && value.length >= 2) {
              const scale = mouseSensitivityRef.current;
              remX += value[0] * scale;
              remY += value[1] * scale;
              const dx = Math.trunc(remX);
              const dy = Math.trunc(remY);
              remX -= dx;
              remY -= dy;
              if (dx === 0 && dy === 0) return;
              return origSend(name, [dx, dy], ...rest);
            }
            return origSend(name, value, ...rest);
          };
        }

        instance.add_listener("download-progress", (e) => {
          if (cancelled) return;
          if (e.lengthComputable && e.total > 0) {
            const pct = Math.round((e.loaded / e.total) * 100);
            setStatusMessage(`에셋 로딩 중: ${e.file_name} (${pct}%)`);
          }
        });

        instance.add_listener("download-error", (e) => {
          if (cancelled) return;
          setErrorMessage(`파일 다운로드 실패: ${e.file_name}`);
          setBootPhase("error");
        });

        const finalizeAfterLoad = () => {
          if (cancelled) return;
          const emuAny: any = instance;

          // Attach virtual Red Book CD-Audio ATAPI handler (after restore_state so cdrom state stays intact)
          if (cdAudioCtrl) {
            cdAudioCtrl.attach(instance);
            if (virtualCdIso) {
              cdAudioCtrl.ensureCdromInserted(instance, virtualCdIso);
            }
          }

          // Ensure Web Audio is unlocked and SB16 DAC sampling rate is synced after snapshot restore
          if (!isMutedRef.current) {
            const audioCtx: AudioContext | undefined = emuAny?.speaker_adapter?.audio_context;
            if (audioCtx && audioCtx.state !== "running") {
              audioCtx.resume().catch(() => {});
            }
            cdAudioCtrl?.unlock();
          }
          const sb16 = emuAny?.v86?.cpu?.devices?.sb16;
          if (sb16 && typeof sb16.sampling_rate === "number" && sb16.sampling_rate > 0) {
            emuAny?.bus?.send?.("dac-tell-sampling-rate", sb16.sampling_rate);
          }

          // Assert COM1 modem control lines high so `echo ... > COM1` in AUTORUN.BAT never blocks
          emuAny?.bus?.send?.("serial0-carrier-detect-input", true);
          emuAny?.bus?.send?.("serial0-data-set-ready-input", true);
          emuAny?.bus?.send?.("serial0-clear-to-send-input", true);

          if (snapshotHasHdb && !baselineReadyRef.current) {
            // Capture fast zero-copy baseline signature AFTER restore_state has swapped in the full D: buffer
            const liveBuf = getLiveHdbBuffer();
            if (liveBuf && liveBuf.byteLength > 512) {
              try {
                baselineFilesRef.current = buildFat16BaselineFromBuffer(liveBuf);
                baselineReadyRef.current = true;
              } catch {
                // ignore baseline extract error
              }
            }
          }
        };

        instance.add_listener("emulator-ready", () => {
          if (cancelled) return;

          emuRunningRef.current = true;
          setProgressPct(100);
          setBootPhase("running");
          fitScreen();
          finalizeAfterLoad();

          if (restoredFromSlot !== null) {
            showToast(
              `⚡ ${formatSlotName(restoredFromSlot)}에서 즉시 이어서 시작 (F5 저장 · F9 로드 · F8 슬롯)`,
              3200,
            );
          }
        });

        // "emulator-loaded" fires strictly AFTER restore_state(initial_state) has swapped in hdb's full buffer
        instance.add_listener("emulator-loaded", () => {
          finalizeAfterLoad();
        });

        // Listen for deterministic COM1 game exit signal from AUTORUN.BAT (`START /W ...`)
        let serialLineBuf = "";
        instance.add_listener("serial0-output-byte", (byte: number) => {
          if (cancelled || !game) return;
          if (byte === 10 || byte === 13) {
            if (serialLineBuf.includes(GAME_EXIT_COM1_TOKEN)) {
              beginAutoExitRef.current("process");
            }
            serialLineBuf = "";
          } else if (byte >= 32 && byte <= 126) {
            serialLineBuf += String.fromCharCode(byte);
            if (serialLineBuf.length > 128) {
              serialLineBuf = serialLineBuf.slice(-64);
            }
            if (serialLineBuf.includes(GAME_EXIT_COM1_TOKEN)) {
              serialLineBuf = "";
              beginAutoExitRef.current("process");
            }
          }
        });

        instance.add_listener("emulator-stopped", () => {
          if (cancelled || isPausedRef.current || !game) return;
          beginAutoExitRef.current("shutdown");
        });

        const onScreenResize = ([w, h]: [number, number, ...unknown[]]) => {
          if (cancelled) return;
          if (w > 0 && h > 0) {
            vmResolutionRef.current = { w, h };
            setVmResolution({ w, h });
            requestAnimationFrame(() => fitScreen(w, h));
          }
        };
        instance.add_listener("screen-set-size", onScreenResize);
        instance.add_listener("screen-set-size-graphical" as any, onScreenResize);

        instance.add_listener("ide-write-end", (info: any) => {
          if (cancelled) return;
          setDiskActive(true);
          if (diskLedTimerRef.current) window.clearTimeout(diskLedTimerRef.current);
          diskLedTimerRef.current = window.setTimeout(() => setDiskActive(false), 400);

          const channelNr = Array.isArray(info) ? info[0] : 0;
          if (channelNr === 0 && hasDDriveRef.current && baselineReadyRef.current && game) {
            lastIdeWriteAtRef.current = Date.now();
            // Non-starving trigger: never let continuous C: (hda) writes postpone D: save detection forever
            if (!autoSyncTimerRef.current) {
              autoSyncTimerRef.current = window.setTimeout(() => {
                autoSyncTimerRef.current = null;
                if (cancelled) return;
                void syncSavesRef.current({ silentIfNoChange: true, isAuto: true });
              }, 1800);
            }
          }
        });
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : "VM 초기화 중 오류가 발생했습니다.");
          setBootPhase("error");
        }
      }
    };

    boot();

    return () => {
      cancelled = true;
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (diskLedTimerRef.current) window.clearTimeout(diskLedTimerRef.current);
      if (autoSyncTimerRef.current) window.clearTimeout(autoSyncTimerRef.current);
      if (autoExitTimerRef.current) window.clearTimeout(autoExitTimerRef.current);
      if (driveStreamIdleTimerRef.current) window.clearTimeout(driveStreamIdleTimerRef.current);
      if (virtualCdAudioRef.current) {
        virtualCdAudioRef.current.destroy();
        virtualCdAudioRef.current = null;
      }
      if (driveDiskCleanupRef.current) {
        driveDiskCleanupRef.current();
        driveDiskCleanupRef.current = null;
      }
      virtualCdIsoRef.current = null;
      delete (window as any).__webWindowsCdAudio;
      if (import.meta.env.DEV) {
        delete (window as any).__webWindowsEmu;
      }
      if (instance) {
        try {
          instance.destroy();
        } catch {
          // ignore cleanup errors
        }
      }
      emulatorRef.current = null;
      hdbBufferRef.current = null;
      baseHdbRef.current = null;
      hasDDriveRef.current = false;
      emuRunningRef.current = false;
      baselineReadyRef.current = false;
    };
  }, [game, osImage, ramMb, vgaRamMb, restoreSnapshot, snapshotKind]);

  /**
   * Guard against accidentally overwriting the live save snapshot with a closed-game Win98 desktop.
   */
  const isSafeToSnapshotGame = useCallback((): { safe: boolean; reason?: string } => {
    if (!emulatorRef.current || !emuRunningRef.current) {
      return { safe: false, reason: "가상 머신이 실행 중이 아닙니다." };
    }
    if (!game) return { safe: true };
    if (autoExitStartedRef.current) {
      return { safe: false, reason: "게임 종료 절차 진행 중입니다." };
    }
    const canvas = screenContainerRef.current?.querySelector("canvas") as HTMLCanvasElement | null;
    if (canvas && isCanvasShowingWin98Desktop(canvas)) {
      return {
        safe: false,
        reason: "게임이 종료된 Windows 바탕화면 상태여서 스냅샷을 덮어쓰지 않았습니다.",
      };
    }
    if (hasDDriveRef.current && baselineReadyRef.current) {
      const hdbBuf = getLiveHdbBuffer();
      if (hdbBuf && hdbBuf.byteLength > 512) {
        try {
          const { hasExitSentinel } = diffFat16BufferFast(hdbBuf, baselineFilesRef.current);
          if (hasExitSentinel) {
            return { safe: false, reason: "게임 프로세스가 이미 종료되었습니다." };
          }
        } catch {
          // ignore
        }
      }
    }
    return { safe: true };
  }, [game, getLiveHdbBuffer]);

  const persistSlotsManifest = useCallback(
    async (next: SnapshotSlotsManifest) => {
      slotsManifestRef.current = next;
      setSlotsManifest(next);
      if (!game) return;
      try {
        if (game.sourceType === "local-dir") {
          await saveLocalGameSlotsManifest(game.id, next);
        } else if (game.sourceType === "browser-dir" && getBrowserGameDirHandle(game.id)) {
          await saveBrowserGameSlotsManifest(game.id, next);
        } else if (game.sourceType === "google-drive") {
          await saveDriveGameSlotsManifest(game, next);
        }
      } catch {
        // Non-fatal manifest persist error
      }
    },
    [game],
  );

  const selectActiveSlot = useCallback(
    (slot: number, announce = true) => {
      const clamped = ((slot % 5) + 5) % 5;
      activeSlotRef.current = clamped;
      setActiveSlot(clamped);
      try {
        window.localStorage.setItem(ACTIVE_SLOT_STORAGE_KEY, String(clamped));
      } catch {
        // ignore
      }
      if (announce) {
        const meta = slotsManifestRef.current[String(clamped)];
        const status = meta ? `저장됨 · ${formatSlotDate(meta.savedAt)}` : "비어 있음";
        showToast(`🎯 ${formatSlotName(clamped)} 선택 (${status}) · F5 저장 / F9 로드`, 2200);
      }
    },
    [showToast],
  );

  /**
   * Capture & save a compact delta-gzipped live game snapshot into `slot` (0 = auto, 1..4 = manual),
   * leaving `.state/quick.v86state` untouched and refusing to overwrite if the game has exited.
   */
  const saveLiveGameSnapshotInternal = useCallback(
    async (opts?: { slot?: number; isAuto?: boolean; label?: string }): Promise<boolean> => {
      const isAuto = opts?.isAuto ?? false;
      const slot = opts?.slot ?? (isAuto ? 0 : activeSlotRef.current);
      const slotLabel = formatSlotName(slot);
      const emu = emulatorRef.current;
      if (!emu || !game) return false;

      const safety = isSafeToSnapshotGame();
      if (!safety.safe) {
        if (!isAuto && safety.reason) {
          showToast(`⚠️ ${safety.reason}`, 3500);
        }
        return false;
      }

      if (snapshotInFlightRef.current) {
        await snapshotInFlightRef.current;
      }

      const run = (async (): Promise<boolean> => {
        if (!isAuto) {
          setIsBusyAction(true);
          showToast(`⚡ ${slotLabel} 저장 중...`, 10000);
        }
        try {
          // Re-check safety immediately before capturing state
          const recheck = isSafeToSnapshotGame();
          if (!recheck.safe) {
            if (!isAuto && recheck.reason) showToast(`⚠️ ${recheck.reason}`, 3500);
            return false;
          }

          const canvas = screenContainerRef.current?.querySelector("canvas") as HTMLCanvasElement | null;
          const thumbDataUrl = captureSlotThumbnail(canvas);
          const stateBuf = await emu.save_state();
          const packed = await packLiveSnapshot(stateBuf, baseHdbRef.current);
          const sizeStr = formatBytes(packed.bytes.byteLength);

          if (game.sourceType === "local-dir") {
            await saveLocalGameSaveState(game.id, packed.bytes, slot);
            showToast(
              isAuto
                ? `⚡ ${slotLabel} 자동 저장 (${sizeStr}${opts?.label ? ` · ${opts.label}` : ""})`
                : `⚡ ${slotLabel} 저장 완료 (${sizeStr})`,
              3000,
            );
          } else if (game.sourceType === "google-drive") {
            await saveDriveGameSaveState(
              game,
              packed.bytes,
              (loaded, total) => {
                if (total > 0) {
                  const pct = Math.min(100, Math.round((loaded / total) * 100));
                  showToast(`☁️ Drive ${slotLabel} 업로드 중... (${pct}%)`, 15000);
                }
              },
              slot,
            );
            showToast(
              isAuto
                ? `☁️ Drive ${slotLabel} 자동 동기화 (${sizeStr}${opts?.label ? ` · ${opts.label}` : ""})`
                : `☁️ Drive ${slotLabel} 저장 완료 (${sizeStr})`,
              3200,
            );
          } else if (game.sourceType === "browser-dir" && getBrowserGameDirHandle(game.id)) {
            await saveBrowserGameSaveState(game.id, packed.bytes, slot);
            showToast(
              isAuto
                ? `⚡ ${slotLabel} 자동 저장 (${sizeStr})`
                : `⚡ ${slotLabel} 로컬 저장 완료 (${sizeStr})`,
              3000,
            );
          } else {
            await saveIdbSnapshot(`game-save:${game.id}:${slot}`, packed.bytes.slice().buffer);
            showToast(`⚡ ${slotLabel} 브라우저 저장 완료 (${sizeStr})`, 3000);
          }

          const nextManifest: SnapshotSlotsManifest = {
            ...slotsManifestRef.current,
            [String(slot)]: {
              slot,
              savedAt: Date.now(),
              bytes: packed.bytes.byteLength,
              thumbDataUrl,
            },
          };
          await persistSlotsManifest(nextManifest);
          return true;
        } catch (err) {
          showToast(
            `${slotLabel} 저장 실패: ${err instanceof Error ? err.message : "오류"}`,
            3500,
          );
          return false;
        } finally {
          if (!isAuto) setIsBusyAction(false);
        }
      })();

      snapshotInFlightRef.current = run;
      try {
        return await run;
      } finally {
        if (snapshotInFlightRef.current === run) {
          snapshotInFlightRef.current = null;
        }
      }
    },
    [game, isSafeToSnapshotGame, persistSlotsManifest, showToast],
  );

  /**
   * Extract changed/created files from FAT16 D: drive (fast zero-copy diff), back them up to
   * Google Drive / Local Folder, and automatically refresh the compact delta-gzip live snapshot
   * so next launch (on ANY device!) resumes in ~0.5–1.5s with all saves intact.
   */
  const syncSavesInternal = useCallback(
    async (opts?: {
      silentIfNoChange?: boolean;
      isAuto?: boolean;
      skipSnapshot?: boolean;
    }): Promise<number> => {
      const silentIfNoChange = opts?.silentIfNoChange ?? false;
      const isAuto = opts?.isAuto ?? false;
      const skipSnapshot = opts?.skipSnapshot ?? false;

      if (!game || !hasDDriveRef.current || !baselineReadyRef.current) {
        if (!silentIfNoChange) showToast("동기화할 D: 드라이브 게임 폴더가 없습니다.");
        return 0;
      }

      if (syncInFlightRef.current) {
        await syncInFlightRef.current;
      }

      const run = (async (): Promise<number> => {
        const hdbBuf = getLiveHdbBuffer();
        if (!hdbBuf || hdbBuf.byteLength <= 512) {
          if (!silentIfNoChange) showToast("D: 드라이브 버퍼를 읽을 수 없습니다.");
          return 0;
        }

        if (!isAuto) setIsBusyAction(true);
        try {
          const { changed, hasExitSentinel } = diffFat16BufferFast(hdbBuf, baselineFilesRef.current);

          if (changed.length === 0) {
            if (hasExitSentinel) {
              beginAutoExitRef.current("process");
            }
            if (!silentIfNoChange) {
              showToast("변경된 세이브 파일이 없습니다.");
            }
            return 0;
          }

          const canWriteLocalServer = game.sourceType === "local-dir";
          const canWriteBrowserDir =
            game.sourceType === "browser-dir" && Boolean(getBrowserGameDirHandle(game.id));
          const canWriteGoogleDrive = game.sourceType === "google-drive";

          if (!canWriteLocalServer && !canWriteBrowserDir && !canWriteGoogleDrive) {
            if (isAuto) return 0;
            for (const item of changed) {
              const copy = new Uint8Array(item.data.byteLength);
              copy.set(item.data);
              saveAs(new Blob([copy]), item.relPath.split("/").pop() || "save.dat");
            }
            showToast(`변경된 파일 ${changed.length}개를 다운로드했습니다.`);
            return changed.length;
          }

          const names = changed
            .slice(0, 2)
            .map((c) => c.relPath)
            .join(", ");
          const suffix = changed.length > 2 ? ` 외 ${changed.length - 2}건` : "";

          // Show instant feedback the moment an in-game save is detected!
          showToast(`💾 세이브 감지 (${names}${suffix}) · 자동 저장 중...`, 8000);

          // Advance baseline immediately so concurrent polls never double-trigger while uploading
          for (const item of changed) {
            baselineFilesRef.current.set(item.relPath.toUpperCase(), {
              origPath: item.relPath,
              size: item.data.byteLength,
              hash: item.hash ?? -1,
              writeTime: item.writeTime,
              writeDate: item.writeDate,
              firstCluster: item.firstCluster,
            });
          }

          // 1. Save compact Auto-Slot snapshot FIRST while game is active (fast 0.5s resume on next launch)
          let savedSnap = false;
          if (!hasExitSentinel && !skipSnapshot && isSafeToSnapshotGame().safe) {
            savedSnap = await saveLiveGameSnapshotInternal({
              slot: 0,
              isAuto: true,
              label: `${names}${suffix}`,
            });
          }

          // 2. Also back up raw D: save files to Local Folder / Google Drive
          for (const item of changed) {
            if (canWriteLocalServer) {
              await uploadLocalWindowsFile(game.id, item.relPath, item.data);
            } else if (canWriteGoogleDrive) {
              await writeDriveGameFile(game, item.relPath, item.data);
            } else {
              await writeBrowserGameFile(game.id, item.relPath, item.data);
            }
          }

          if (hasExitSentinel) {
            const targetLabel = canWriteGoogleDrive ? "☁️ Google Drive" : "💾 로컬 폴더";
            showToast(`${targetLabel} 세이브 저장 완료: ${names}${suffix}`, 3000);
            beginAutoExitRef.current("process");
            return changed.length;
          }

          if (!savedSnap) {
            const targetLabel = canWriteGoogleDrive ? "☁️ Google Drive" : "💾 로컬 폴더";
            showToast(`${targetLabel} 세이브 동기화 완료 (${changed.length}개): ${names}${suffix}`, 3200);
          }

          return changed.length;
        } catch (err) {
          showToast(
            `세이브 동기화 실패: ${err instanceof Error ? err.message : "알 수 없는 오류"}`,
            3500,
          );
          return 0;
        } finally {
          if (!isAuto) setIsBusyAction(false);
        }
      })();

      syncInFlightRef.current = run;
      try {
        return await run;
      } finally {
        if (syncInFlightRef.current === run) {
          syncInFlightRef.current = null;
        }
      }
    },
    [game, getLiveHdbBuffer, isSafeToSnapshotGame, saveLiveGameSnapshotInternal, showToast],
  );

  useEffect(() => {
    syncSavesRef.current = syncSavesInternal;
  }, [syncSavesInternal]);

  const handleSyncSaves = useCallback(
    async (silentIfNoChange = false): Promise<number> => {
      return syncSavesInternal({ silentIfNoChange, isAuto: false });
    },
    [syncSavesInternal],
  );

  /**
   * Flush trailing Windows 98 disk writes (waiting briefly if IDE writes just occurred) and sync saves.
   * When exiting after the game closed (`skipSnapshot = true`), protects the last in-game snapshot.
   */
  const flushAndSyncBeforeExit = useCallback(
    async (skipSnapshot = false) => {
      if (snapshotInFlightRef.current) {
        await snapshotInFlightRef.current;
      }
      if (!game || !hasDDriveRef.current || !baselineReadyRef.current) return;
      if (autoSyncTimerRef.current) {
        window.clearTimeout(autoSyncTimerRef.current);
        autoSyncTimerRef.current = null;
      }
      const sinceLastWrite = Date.now() - lastIdeWriteAtRef.current;
      if (sinceLastWrite < 1200) {
        await new Promise((r) => window.setTimeout(r, 1200 - sinceLastWrite));
      }
      await syncSavesInternal({ silentIfNoChange: true, isAuto: false, skipSnapshot });
      if (snapshotInFlightRef.current) {
        await snapshotInFlightRef.current;
      }
    },
    [game, syncSavesInternal],
  );

  const cancelAutoExit = useCallback(() => {
    autoExitCancelledRef.current = true;
    autoExitStartedRef.current = false;
    if (autoExitTimerRef.current) {
      window.clearTimeout(autoExitTimerRef.current);
      autoExitTimerRef.current = null;
    }
    setAutoExitBanner(null);
    showToast("Windows 데스크톱에 머무릅니다 (좌측 🚪 버튼으로 언제든 돌아갈 수 있습니다)", 2800);
  }, [showToast]);

  const beginAutoExit = useCallback(
    (reason: "process" | "desktop" | "shutdown") => {
      if (autoExitCancelledRef.current || autoExitStartedRef.current) return;
      autoExitStartedRef.current = true;
      try {
        if (document.pointerLockElement) {
          document.exitPointerLock?.();
        }
      } catch {
        // ignore pointer lock exit errors
      }
      const msg =
        reason === "shutdown"
          ? "Windows가 종료되었습니다 · 세이브를 저장하고 런처로 돌아갑니다..."
          : "게임이 종료되었습니다 · 세이브를 저장하고 런처로 돌아갑니다...";
      setAutoExitBanner(msg);

      const delayMs = reason === "desktop" ? 1800 : 1200;
      autoExitTimerRef.current = window.setTimeout(async () => {
        if (autoExitCancelledRef.current) return;
        // Never overwrite save.v86state.gz with a closed-game desktop!
        await flushAndSyncBeforeExit(true);
        if (autoExitCancelledRef.current) return;
        onExit();
      }, delayMs);
    },
    [flushAndSyncBeforeExit, onExit],
  );

  useEffect(() => {
    beginAutoExitRef.current = beginAutoExit;
  }, [beginAutoExit]);

  // Auto-sync when browser tab becomes hidden + lightweight 3s fallback poll so Win98 lazy-writes
  // or starved IDE timers can never miss an in-game save.
  useEffect(() => {
    if (!game || bootPhase !== "running") return;
    const onVisChange = () => {
      if (document.visibilityState === "hidden" && hasDDriveRef.current && baselineReadyRef.current) {
        void syncSavesRef.current({ silentIfNoChange: true, isAuto: true });
      }
    };
    document.addEventListener("visibilitychange", onVisChange);

    const pollId = window.setInterval(() => {
      if (
        !hasDDriveRef.current ||
        !baselineReadyRef.current ||
        syncInFlightRef.current ||
        snapshotInFlightRef.current ||
        autoExitStartedRef.current ||
        isPausedRef.current
      ) {
        return;
      }
      const hdbBuf = getLiveHdbBuffer();
      if (!hdbBuf || hdbBuf.byteLength <= 512) return;
      try {
        const { changed, hasExitSentinel } = diffFat16BufferFast(hdbBuf, baselineFilesRef.current);
        if (changed.length > 0) {
          void syncSavesRef.current({ silentIfNoChange: true, isAuto: true });
        } else if (hasExitSentinel) {
          beginAutoExitRef.current("process");
        }
      } catch {
        // ignore poll diff errors
      }
    }, 3000);

    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      window.clearInterval(pollId);
    };
  }, [game, bootPhase, getLiveHdbBuffer]);

  // Fallback game-exit detector for existing snapshots (detects return to bare Win98 teal/checker desktop).
  // Must NOT arm during DOS/Win98 cold boot (320x400 splash, 640x480 black hourglass, or initial startup desktop).
  useEffect(() => {
    if (!game || bootPhase !== "running") return;
    let nonDesktopPolls = 0;
    let desktopPolls = 0;
    let hasSeenGame = false;

    const timer = window.setInterval(() => {
      if (autoExitCancelledRef.current || autoExitStartedRef.current || isPausedRef.current) return;
      const canvas = screenContainerRef.current?.querySelector("canvas") as HTMLCanvasElement | null;
      if (!canvas) return;
      const inWindowsGui = canvas.width >= 640 && canvas.height >= 480;
      const showingDesktop = inWindowsGui && isCanvasShowingWin98Desktop(canvas);
      if (!hasSeenGame) {
        if (inWindowsGui && !showingDesktop && !isCanvasMostlyBlack(canvas)) {
          nonDesktopPolls++;
          // Require at least 5 seconds (10 polls) of active graphical game frames at >=640x480
          if (nonDesktopPolls >= 10) {
            hasSeenGame = true;
          }
        } else {
          nonDesktopPolls = 0;
        }
        return;
      }

      if (showingDesktop) {
        desktopPolls++;
        if (desktopPolls >= 3) {
          beginAutoExitRef.current("desktop");
        }
      } else {
        desktopPolls = 0;
      }
    }, 500);

    return () => window.clearInterval(timer);
  }, [game, bootPhase]);

  const handleResetSaves = useCallback(async () => {
    if (!game) return;
    const storageLabel = game.sourceType === "google-drive" ? "Google Drive" : "로컬 폴더";
    if (!confirm(`${storageLabel}의 세이브 파일을 초기 백업 상태로 복원하시겠습니까?`)) return;
    setIsBusyAction(true);
    try {
      if (game.sourceType === "local-dir") {
        await resetLocalWindowsFiles(game.id);
      } else if (game.sourceType === "google-drive") {
        await resetDriveGameFiles(game);
      } else if (game.sourceType === "browser-dir") {
        await resetBrowserGameFiles(game.id);
      }
      showToast("🔄 초기 세이브 백업으로 복원했습니다. 재시작 시 반영됩니다.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "세이브 초기화 실패");
    } finally {
      setIsBusyAction(false);
    }
  }, [game, showToast]);

  const handleSaveSlot = useCallback(
    async (slotOverride?: number) => {
      const emu = emulatorRef.current;
      if (!emu || bootPhase !== "running") return;

      if (game) {
        const targetSlot = slotOverride ?? activeSlotRef.current;
        const safety = isSafeToSnapshotGame();
        if (!safety.safe) {
          showToast(`⚠️ ${safety.reason || "현재 상태에서는 스냅샷을 저장할 수 없습니다."}`, 3500);
          return;
        }
        if (hasDDriveRef.current && baselineReadyRef.current) {
          await syncSavesInternal({ silentIfNoChange: true, isAuto: true, skipSnapshot: true });
        }
        await saveLiveGameSnapshotInternal({ slot: targetSlot, isAuto: false });
        return;
      }

      if (osImage) {
        setIsBusyAction(true);
        showToast("⚡ OS 부팅 스냅샷 저장 중...", 10000);
        try {
          const stateBuf = await emu.save_state();
          if (osImage.sourceType === "local-server") {
            const res = await saveLocalOsSnapshot(osImage.fileName, stateBuf);
            showToast(`⚡ OS 부팅 스냅샷 저장 완료 (${formatBytes(res.bytes)}) — 다음부터 1초 부팅!`);
          } else if (osImage.sourceType === "google-drive") {
            await saveDriveOsSnapshot(osImage, stateBuf, (loaded, total) => {
              const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
              showToast(`☁️ Google Drive OS 스냅샷 업로드 중... (${pct}%)`, 15000);
            });
            showToast(`☁️ Google Drive OS 스냅샷 저장 완료 (${formatBytes(stateBuf.byteLength)})`);
          } else if (osImage.sourceType === "browser-dir") {
            await saveBrowserOsSnapshot(osImage.fileName, stateBuf);
            showToast(`⚡ OS 부팅 스냅샷 저장 완료 (${formatBytes(stateBuf.byteLength)})`);
          } else {
            await saveIdbSnapshot(`os:${osImage.fileName}`, stateBuf);
            showToast(`⚡ OS 스냅샷 브라우저 저장 완료 (${formatBytes(stateBuf.byteLength)})`);
          }
        } catch (err) {
          showToast(`스냅샷 저장 실패: ${err instanceof Error ? err.message : "오류"}`, 3500);
        } finally {
          setIsBusyAction(false);
        }
      }
    },
    [bootPhase, game, osImage, isSafeToSnapshotGame, saveLiveGameSnapshotInternal, showToast, syncSavesInternal],
  );

  const handleSaveSnapshot = useCallback(async () => {
    await handleSaveSlot(activeSlotRef.current);
  }, [handleSaveSlot]);

  /**
   * Load a specific snapshot slot (0..4, or -1 for clean initial title-screen `quick.v86state`).
   */
  const handleLoadSlot = useCallback(
    async (slotOverride?: number) => {
      const emu = emulatorRef.current;
      if (!emu || bootPhase !== "running") return;
      const targetSlot = slotOverride ?? activeSlotRef.current;
      const label = targetSlot === -1 ? "초기 타이틀 스냅샷" : formatSlotName(targetSlot);

      setIsBusyAction(true);
      showToast(`⏪ ${label} 복원 중...`, 10000);
      try {
        let stateBuf: ArrayBuffer | null = null;
        if (game) {
          const loadBaseQuick = async (): Promise<ArrayBuffer | null> => {
            if (game.sourceType === "local-dir") return loadLocalGameSnapshot(game.id);
            if (game.sourceType === "google-drive") return loadDriveGameSnapshot(game);
            if (game.sourceType === "browser-dir") return loadBrowserGameSnapshot(game.id);
            return loadIdbSnapshot(`game:${game.id}`);
          };

          if (targetSlot === -1) {
            stateBuf = await loadBaseQuick();
          } else {
            let packedSave: ArrayBuffer | null = null;
            if (game.sourceType === "local-dir") {
              packedSave = await loadLocalGameSaveState(game.id, targetSlot);
            } else if (game.sourceType === "google-drive") {
              packedSave = await loadDriveGameSaveState(game, undefined, targetSlot);
            } else if (game.sourceType === "browser-dir") {
              packedSave = await loadBrowserGameSaveState(game.id, targetSlot);
            } else {
              packedSave = await loadIdbSnapshot(`game-save:${game.id}:${targetSlot}`);
            }

            if (!packedSave) {
              showToast(`${label}에 저장된 스냅샷이 없습니다 (F5로 먼저 저장하세요)`, 2600);
              return;
            }

            stateBuf = await unpackLiveSnapshot(packedSave, async () => {
              if (baseHdbRef.current) return baseHdbRef.current;
              const base = await loadBaseQuick();
              if (!base) return null;
              baseHdbRef.current = extractBaseHdbFromV86State(base);
              return baseHdbRef.current;
            });
          }
        } else if (osImage) {
          if (osImage.sourceType === "local-server") {
            stateBuf = await loadLocalOsSnapshot(osImage.fileName);
          } else if (osImage.sourceType === "google-drive") {
            stateBuf = await loadDriveOsSnapshot(osImage);
          } else if (osImage.sourceType === "browser-dir") {
            stateBuf = await loadBrowserOsSnapshot(osImage.fileName);
          } else {
            stateBuf = await loadIdbSnapshot(`os:${osImage.fileName}`);
          }
        }

        if (!stateBuf) {
          showToast(`${label}을 찾을 수 없습니다.`);
          return;
        }

        await emu.restore_state(stateBuf);
        if (hasDDriveRef.current) {
          const liveBuf = getLiveHdbBuffer();
          if (liveBuf && liveBuf.byteLength > 512) {
            try {
              baselineFilesRef.current = buildFat16BaselineFromBuffer(liveBuf);
              baselineReadyRef.current = true;
            } catch {
              // ignore
            }
          }
        }
        if (virtualCdAudioRef.current) {
          virtualCdAudioRef.current.attach(emu);
          if (virtualCdIsoRef.current) {
            virtualCdAudioRef.current.ensureCdromInserted(emu, virtualCdIsoRef.current);
          }
        }
        const emuAny: any = emu;
        const sb16 = emuAny?.v86?.cpu?.devices?.sb16;
        if (sb16 && typeof sb16.sampling_rate === "number" && sb16.sampling_rate > 0) {
          emuAny?.bus?.send?.("dac-tell-sampling-rate", sb16.sampling_rate);
        }
        showToast(`⏪ ${label} 즉시 복원 완료!`, 2400);
      } catch (err) {
        showToast(
          `${label} 복원 실패: ${err instanceof Error ? err.message : "저장된 스냅샷 없음"}`,
          3200,
        );
      } finally {
        setIsBusyAction(false);
      }
    },
    [bootPhase, game, osImage, getLiveHdbBuffer, showToast],
  );

  const handleLoadSnapshot = useCallback(async () => {
    await handleLoadSlot(activeSlotRef.current);
  }, [handleLoadSlot]);

  const handleDeleteSlot = useCallback(
    async (slot: number) => {
      if (!game) return;
      const label = formatSlotName(slot);
      if (!confirm(`${label}의 스냅샷을 삭제하시겠습니까?`)) return;
      setIsBusyAction(true);
      try {
        if (game.sourceType === "local-dir") {
          await deleteLocalGameSaveState(game.id, slot);
        } else if (game.sourceType === "google-drive") {
          await deleteDriveGameSaveState(game, slot);
        } else if (game.sourceType === "browser-dir") {
          await deleteBrowserGameSaveState(game.id, slot);
        } else {
          await deleteIdbSnapshot(`game-save:${game.id}:${slot}`);
        }
        const nextManifest: SnapshotSlotsManifest = { ...slotsManifestRef.current };
        delete nextManifest[String(slot)];
        await persistSlotsManifest(nextManifest);
        showToast(`🗑️ ${label} 삭제 완료`, 2200);
      } catch (err) {
        showToast(`삭제 실패: ${err instanceof Error ? err.message : "오류"}`);
      } finally {
        setIsBusyAction(false);
      }
    },
    [game, persistSlotsManifest, showToast],
  );

  // Global snapshot hotkeys (capture phase so they work even with Pointer Lock and prevent F5 reload):
  //   F5 = Quick Save active slot | F9 = Quick Load active slot
  //   F6 / F7 = Prev / Next slot  | F8 = Toggle Save-State Slots panel
  useEffect(() => {
    if (!game || bootPhase !== "running") return;
    const onHotkeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.code === "F5" || e.key === "F5") {
        e.preventDefault();
        e.stopImmediatePropagation();
        void handleSaveSlot(activeSlotRef.current);
      } else if (e.code === "F9" || e.key === "F9") {
        e.preventDefault();
        e.stopImmediatePropagation();
        void handleLoadSlot(activeSlotRef.current);
      } else if (e.code === "F6" || e.key === "F6") {
        e.preventDefault();
        e.stopImmediatePropagation();
        selectActiveSlot(activeSlotRef.current - 1, true);
      } else if (e.code === "F7" || e.key === "F7") {
        e.preventDefault();
        e.stopImmediatePropagation();
        selectActiveSlot(activeSlotRef.current + 1, true);
      } else if (e.code === "F8" || e.key === "F8") {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSlotsOpen((open) => {
          const next = !open;
          if (next) {
            setMenuOpen(false);
            try {
              if (document.pointerLockElement) document.exitPointerLock?.();
            } catch {
              // ignore
            }
          }
          return next;
        });
      }
    };
    window.addEventListener("keydown", onHotkeyDown, true);
    return () => window.removeEventListener("keydown", onHotkeyDown, true);
  }, [game, bootPhase, handleSaveSlot, handleLoadSlot, selectActiveSlot]);

  const handleSwapCdrom = useCallback(async () => {
    const emu = emulatorRef.current;
    if (!emu) return;
    const files = await fileDialog({ accept: ".iso" });
    if (!files || !files[0]) return;
    const file = files[0];
    try {
      await emu.set_cdrom({ buffer: file as unknown as ArrayBuffer, async: true } as any);
      setMountedCdromName(file.name);
      showToast(`💿 CD-ROM 교체 완료: ${file.name}`);
    } catch (err) {
      showToast(`CD-ROM 마운트 실패: ${err instanceof Error ? err.message : "오류"}`);
    }
  }, [showToast]);

  const handleCaptureCover = useCallback(async () => {
    const container = screenContainerRef.current;
    const canvas = container?.querySelector("canvas") as HTMLCanvasElement | null;
    if (!canvas || canvas.width === 0) {
      showToast("캡처할 화면 캔버스가 아직 준비되지 않았습니다.");
      return;
    }

    canvas.toBlob(async (blob) => {
      if (!blob) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (game && game.sourceType === "local-dir") {
        await uploadLocalWindowsFile(game.id, "cover.png", bytes);
        showToast("🖼️ 현재 화면을 cover.png로 저장했습니다.");
      } else if (game && game.sourceType === "google-drive") {
        await writeDriveGameFile(game, "cover.png", bytes);
        showToast("🖼️ 현재 화면을 Google Drive의 cover.png로 저장했습니다.");
      } else if (game && game.sourceType === "browser-dir" && getBrowserGameDirHandle(game.id)) {
        await writeBrowserGameFile(game.id, "cover.png", bytes);
        showToast("🖼️ 현재 화면을 로컬 폴더의 cover.png로 저장했습니다.");
      } else {
        saveAs(blob, `${game?.id || "windows"}-cover.png`);
        showToast("🖼️ 스크린샷을 다운로드했습니다.");
      }
    }, "image/png");
  }, [game, showToast]);

  const handleTogglePause = useCallback(async () => {
    const emu = emulatorRef.current;
    if (!emu) return;
    if (isPaused) {
      isPausedRef.current = false;
      await emu.run();
      setIsPaused(false);
      virtualCdAudioRef.current?.setVmPaused(false);
      showToast("▶️ 에뮬레이션 재개");
    } else {
      isPausedRef.current = true;
      await emu.stop();
      setIsPaused(true);
      virtualCdAudioRef.current?.setVmPaused(true);
      showToast("⏸️ 에뮬레이션 일시정지");
    }
  }, [isPaused, showToast]);

  const handleToggleMute = useCallback(() => {
    const emu: any = emulatorRef.current;
    const audioCtx: AudioContext | undefined = emu?.speaker_adapter?.audio_context;
    if (isMuted) {
      isMutedRef.current = false;
      audioCtx?.resume().catch(() => {});
      virtualCdAudioRef.current?.setMuted(false);
      virtualCdAudioRef.current?.unlock();
      setIsMuted(false);
      showToast("🔊 사운드 켜짐");
    } else {
      isMutedRef.current = true;
      audioCtx?.suspend().catch(() => {});
      virtualCdAudioRef.current?.setMuted(true);
      setIsMuted(true);
      showToast("🔇 사운드 음소거");
    }
  }, [isMuted, showToast]);

  const handleSendCombo = useCallback(
    (label: string, codes: string[]) => {
      const emu = emulatorRef.current;
      if (!emu) return;
      emu.keyboard_send_scancodes(buildComboScancodes(codes));
      showToast(`⌨️ ${label} 전송`, 1400);
      setMenuOpen(false);
    },
    [showToast],
  );

  const handleChangeMouseSensitivity = useCallback(
    (next: number) => {
      mouseSensitivityRef.current = next;
      setMouseSensitivity(next);
      try {
        window.localStorage.setItem(MOUSE_SENS_STORAGE_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      showToast(`🖱️ 마우스 감도 ${Math.round(next * 100)}%`, 1400);
    },
    [showToast],
  );

  const handleLockMouse = useCallback(() => {
    const emu = emulatorRef.current;
    if (!emu) return;
    try {
      emu.lock_mouse();
      showToast("🖱️ 마우스 캡처 활성화 (ESC로 해제)", 2000);
    } catch {
      showToast("화면을 클릭한 뒤 다시 시도해 주세요.");
    }
  }, [showToast]);

  const handleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  const handleRestartVm = useCallback(() => {
    const emu = emulatorRef.current;
    if (!emu) return;
    if (!confirm("가상 머신을 재부팅하시겠습니까? (저장하지 않은 메모리는 초기화됩니다)")) return;
    emu.restart();
    showToast("🔄 가상 머신 재부팅 중...");
    setMenuOpen(false);
  }, [showToast]);

  const handleSafeExit = useCallback(async () => {
    if (autoExitTimerRef.current) {
      window.clearTimeout(autoExitTimerRef.current);
      autoExitTimerRef.current = null;
    }
    if (game && hasDDriveRef.current && bootPhase === "running") {
      try {
        await flushAndSyncBeforeExit();
      } catch {
        // Proceed with exit even if sync fails
      }
    }
    onExit();
  }, [game, bootPhase, flushAndSyncBeforeExit, onExit]);

  return (
    <div class="game">
      {/* Side / Top Control Toolbar (matching web-dosbox layout) */}
      <header class="game__header">
        <nav class="game__header__nav">
          {/* Menu Toggle */}
          <button
            type="button"
            class={`game__header__item ${menuOpen ? "bg-sky-500/30 text-sky-300" : ""}`}
            onClick={() => setMenuOpen((o) => !o)}
            title="메뉴 열기 / 닫기"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor" className="size-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" />
            </svg>
          </button>

          {/* Sync Saves to Local Folder (when D: drive mounted) */}
          {hasDDrive && (
            <button
              type="button"
              class="game__header__item text-emerald-300"
              onClick={() => handleSyncSaves(false)}
              disabled={isBusyAction || bootPhase !== "running"}
              title={
                isGoogleDriveSession
                  ? "D: 드라이브 세이브 파일을 Google Drive에 즉시 동기화"
                  : "D: 드라이브 세이브 파일을 로컬 폴더에 즉시 동기화"
              }
            >
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
              </svg>
            </button>
          )}

          {/* Quick Save VM Snapshot (Active Slot) [F5] */}
          <button
            type="button"
            class="game__header__item relative text-sky-300"
            onClick={handleSaveSnapshot}
            disabled={isBusyAction || bootPhase !== "running"}
            title={
              game
                ? `${formatSlotName(activeSlot)}에 스냅샷 저장 [F5]`
                : "현재 VM 상태 스냅샷 저장 (다음에 1초 복원)"
            }
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="m3.75 13.5 10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75Z" />
            </svg>
            {game && (
              <span class="absolute bottom-0.5 right-0.5 text-[9px] font-mono font-black leading-none px-1 py-0.5 rounded bg-sky-500 text-gray-950">
                {formatSlotShortBadge(activeSlot)}
              </span>
            )}
          </button>

          {/* Quick Load VM Snapshot (Active Slot) [F9] */}
          {game && (
            <button
              type="button"
              class="game__header__item text-violet-300"
              onClick={handleLoadSnapshot}
              disabled={isBusyAction || bootPhase !== "running"}
              title={`${formatSlotName(activeSlot)}에서 스냅샷 로드 [F9]`}
            >
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 15 3 9m0 0 6-6M3 9h12a6 6 0 0 1 0 12h-3" />
              </svg>
            </button>
          )}

          {/* Save-State Slots Panel Toggle [F8] */}
          {game && (
            <button
              type="button"
              class={`game__header__item ${slotsOpen ? "bg-sky-500/30 text-sky-300" : "text-amber-300"}`}
              onClick={() => {
                setMenuOpen(false);
                setSlotsOpen((o) => !o);
              }}
              disabled={bootPhase !== "running"}
              title="스냅샷 슬롯 관리 [F8] (F6/F7 슬롯 전환)"
            >
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6.878V6a2.25 2.25 0 0 1 2.25-2.25h7.5A2.25 2.25 0 0 1 18 6v.878m-12 0c.235-.083.487-.128.75-.128h10.5c.263 0 .515.045.75.128m-12 0A2.25 2.25 0 0 0 4.5 9v.878m13.5-3A2.25 2.25 0 0 1 19.5 9v.878m0 0a2.246 2.246 0 0 0-.75-.128H5.25c-.263 0-.515.045-.75.128m15 0A2.25 2.25 0 0 1 21 12v6a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 18v-6c0-.98.626-1.813 1.5-2.122" />
              </svg>
            </button>
          )}

          {/* Mouse Lock */}
          <button
            type="button"
            class={`game__header__item ${isPointerLocked ? "bg-sky-500/30 text-sky-300" : ""}`}
            onClick={handleLockMouse}
            title="마우스 캡처 (Windows 내부 커서 동기화, ESC로 해제)"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.042 21.672 13.684 16.6m0 0-2.51 2.225.569-9.47 5.227 7.917-3.286-.672ZM12 2.25V4.5m5.834.166-1.591 1.591M20.25 10.5H18M7.757 14.743l-1.59 1.59M6 10.5H3.75m4.007-4.243-1.59-1.59" />
            </svg>
          </button>

          {/* Pause / Resume */}
          <button
            type="button"
            class={`game__header__item ${isPaused ? "text-amber-400" : ""}`}
            onClick={handleTogglePause}
            title={isPaused ? "재개" : "일시정지"}
          >
            {isPaused ? (
              <svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24" className="size-5">
                <path fillRule="evenodd" d="M4.5 5.653c0-1.427 1.529-2.33 2.779-1.643l11.54 6.347c1.295.712 1.295 2.573 0 3.286L7.28 19.99c-1.25.687-2.779-.217-2.779-1.643V5.653Z" clipRule="evenodd" />
              </svg>
            ) : (
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor" className="size-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25v13.5m-7.5-13.5v13.5" />
              </svg>
            )}
          </button>

          {/* Mute */}
          <button
            type="button"
            class={`game__header__item ${isMuted ? "text-red-400" : ""}`}
            onClick={handleToggleMute}
            title={isMuted ? "음소거 해제" : "음소거"}
          >
            {isMuted ? (
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M17.25 9.75 19.5 12m0 0 2.25 2.25M19.5 12l2.25-2.25M19.5 12l-2.25 2.25m-10.5-6 4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
              </svg>
            ) : (
              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
                <path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
              </svg>
            )}
          </button>

          {/* Fullscreen */}
          <button
            type="button"
            class="game__header__item"
            onClick={handleFullscreen}
            title="전체화면 전환"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.7} stroke="currentColor" className="size-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15" />
            </svg>
          </button>

          {/* Disk Activity LED */}
          <div
            class="mt-auto hidden landscape:flex flex-col items-center gap-1 py-2"
            title={`가상 하드디스크 활동 (${vmResolution.w}x${vmResolution.h})`}
          >
            <span
              class={`w-2 h-2 rounded-full transition-colors ${
                diskActive ? "bg-emerald-400 shadow-sm shadow-emerald-400" : "bg-gray-700"
              }`}
            />
            <span class="text-[9px] font-mono text-gray-500">HDD</span>
          </div>

          {/* Exit to Launcher */}
          <button
            type="button"
            class="game__header__item text-red-400 ml-auto landscape:ml-0"
            onClick={handleSafeExit}
            title="런처로 돌아가기"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="currentColor" className="size-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0 0 13.5 3h-6a2.25 2.25 0 0 0-2.25 2.25v13.5A2.25 2.25 0 0 0 7.5 21h6a2.25 2.25 0 0 0 2.25-2.25V15m3 0 3-3m0 0-3-3m3 3H9" />
            </svg>
          </button>
        </nav>

        {/* Expandable Action Drawer */}
        <div class={`game__header__fns ${menuOpen ? "game__header__fns--toggled" : ""}`}>
          <div class="px-4 py-2 border-b border-gray-700/80">
            <div class="flex items-center justify-between gap-2">
              <div class="text-xs font-bold text-sky-300 truncate max-w-[170px]">{displayTitle}</div>
              <span
                class={`px-1.5 py-0.5 rounded text-[9px] font-mono shrink-0 ${
                  isGoogleDriveSession
                    ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                    : "bg-gray-800 text-gray-300 border border-gray-700"
                }`}
              >
                {isGoogleDriveSession ? "☁️ Drive" : "💻 로컬"}
              </span>
            </div>
            <div class="text-[10px] font-mono text-gray-400">
              {ramMb}MB RAM · {vmResolution.w}×{vmResolution.h}
              {mountedCdromName ? ` · 💿 ${mountedCdromName}` : ""}
              {playingBgmTrack ? ` · 🎵 Track ${playingBgmTrack.track}` : ""}
            </div>
          </div>

          <button
            type="button"
            class="game__header__fns__item text-sky-300"
            onClick={() => {
              setMenuOpen(false);
              handleSaveSnapshot();
            }}
            disabled={isBusyAction || bootPhase !== "running"}
          >
            <span>⚡</span>
            <span>{game ? `${formatSlotName(activeSlot)} 저장 (F5)` : "OS 부팅 완료 스냅샷 저장"}</span>
          </button>

          <button
            type="button"
            class="game__header__fns__item text-violet-300"
            onClick={() => {
              setMenuOpen(false);
              handleLoadSnapshot();
            }}
            disabled={isBusyAction || bootPhase !== "running"}
          >
            <span>⏪</span>
            <span>{game ? `${formatSlotName(activeSlot)} 로드 (F9)` : "저장된 스냅샷 즉시 복원"}</span>
          </button>

          {game && (
            <button
              type="button"
              class="game__header__fns__item text-amber-300"
              onClick={() => {
                setMenuOpen(false);
                setSlotsOpen(true);
              }}
              disabled={bootPhase !== "running"}
            >
              <span>🗂️</span>
              <span>스냅샷 슬롯 관리 (F8)</span>
            </button>
          )}

          {hasDDrive && (
            <>
              <div class="my-1 border-t border-gray-700/70" />
              <button
                type="button"
                class="game__header__fns__item text-emerald-300"
                onClick={() => {
                  setMenuOpen(false);
                  handleSyncSaves(false);
                }}
                disabled={isBusyAction || bootPhase !== "running"}
              >
                <span>💾</span>
                <span>
                  {isGoogleDriveSession
                    ? "D: 드라이브 세이브 Drive 동기화"
                    : "D: 드라이브 세이브 로컬 동기화"}
                </span>
              </button>
              <button
                type="button"
                class="game__header__fns__item text-amber-300"
                onClick={() => {
                  setMenuOpen(false);
                  handleResetSaves();
                }}
                disabled={isBusyAction}
              >
                <span>🔄</span>
                <span>세이브 초기 백업으로 복원</span>
              </button>
            </>
          )}

          <div class="my-1 border-t border-gray-700/70" />

          <button
            type="button"
            class="game__header__fns__item"
            onClick={() => {
              setMenuOpen(false);
              handleSwapCdrom();
            }}
            disabled={bootPhase !== "running"}
          >
            <span>💿</span>
            <span>CD-ROM (.iso) 교체 / 마운트...</span>
          </button>

          <button
            type="button"
            class="game__header__fns__item"
            onClick={() => {
              setMenuOpen(false);
              handleCaptureCover();
            }}
            disabled={bootPhase !== "running"}
          >
            <span>🖼️</span>
            <span>현재 화면을 커버로 저장 (cover.png)</span>
          </button>

          <button
            type="button"
            class="game__header__fns__item"
            onClick={() => {
              setPixelated((p) => !p);
              setMenuOpen(false);
            }}
          >
            <span>🖥️</span>
            <span>화면 보간: {pixelated ? "픽셀 선명(Nearest)" : "부드럽게(Smooth)"}</span>
          </button>

          <div class="px-4 py-1.5 space-y-1">
            <div class="flex items-center justify-between text-[11px] text-gray-300">
              <span>🖱️ 마우스 감도</span>
              <span class="font-mono text-sky-300">{Math.round(mouseSensitivity * 100)}%</span>
            </div>
            <div class="grid grid-cols-5 gap-1">
              {MOUSE_SENS_PRESETS.map((val) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => handleChangeMouseSensitivity(val)}
                  class={`py-1 text-[10px] font-mono rounded border transition-colors ${
                    Math.abs(mouseSensitivity - val) < 0.01
                      ? "bg-sky-500 text-gray-950 font-bold border-sky-400"
                      : "bg-gray-900 hover:bg-gray-700 text-gray-300 border-gray-700"
                  }`}
                >
                  {Math.round(val * 100)}%
                </button>
              ))}
            </div>
          </div>

          <div class="my-1 border-t border-gray-700/70" />
          <div class="px-4 py-1 text-[10px] font-mono uppercase text-gray-500">특수 키 전송</div>

          <div class="grid grid-cols-2 gap-1 px-3 py-1">
            <button
              type="button"
              class="px-2 py-1 text-[11px] font-mono rounded bg-gray-900 hover:bg-gray-700 text-gray-200 border border-gray-700"
              onClick={() => handleSendCombo("Win 키", ["MetaLeft"])}
            >
              ⊞ Win
            </button>
            <button
              type="button"
              class="px-2 py-1 text-[11px] font-mono rounded bg-gray-900 hover:bg-gray-700 text-gray-200 border border-gray-700"
              onClick={() => handleSendCombo("Alt+Tab", ["AltLeft", "Tab"])}
            >
              Alt+Tab
            </button>
            <button
              type="button"
              class="px-2 py-1 text-[11px] font-mono rounded bg-gray-900 hover:bg-gray-700 text-gray-200 border border-gray-700"
              onClick={() => handleSendCombo("Alt+Enter", ["AltLeft", "Enter"])}
            >
              Alt+Enter
            </button>
            <button
              type="button"
              class="px-2 py-1 text-[11px] font-mono rounded bg-gray-900 hover:bg-gray-700 text-gray-200 border border-gray-700"
              onClick={() => handleSendCombo("Alt+F4", ["AltLeft", "F4"])}
            >
              Alt+F4
            </button>
            <button
              type="button"
              class="col-span-2 px-2 py-1 text-[11px] font-mono rounded bg-red-950/60 hover:bg-red-900/60 text-red-200 border border-red-800/50"
              onClick={() => handleSendCombo("Ctrl+Alt+Del", ["ControlLeft", "AltLeft", "Delete"])}
            >
              Ctrl + Alt + Del
            </button>
          </div>

          <div class="my-1 border-t border-gray-700/70" />

          <button
            type="button"
            class="game__header__fns__item text-amber-300"
            onClick={handleRestartVm}
          >
            <span>🔌</span>
            <span>가상 머신 재부팅</span>
          </button>

          <button
            type="button"
            class="game__header__fns__item text-red-400"
            onClick={() => {
              setMenuOpen(false);
              handleSafeExit();
            }}
          >
            <span>🚪</span>
            <span>런처로 돌아가기</span>
          </button>
        </div>
      </header>

      {/* Main VM Display Area */}
      <main
        ref={screenWrapRef}
        class="game__screen"
        onClick={() => {
          if (menuOpen) setMenuOpen(false);
          if (slotsOpen) setSlotsOpen(false);
        }}
      >
        {/* v86 Screen Container (must have 1 text <div> and 1 <canvas>) */}
        <div
          ref={screenContainerRef}
          class={`v86-screen-container ${pixelated ? "v86-screen-container--pixelated" : ""}`}
          onClick={() => {
            if (bootPhase === "running" && !isPointerLocked) {
              // Click activates AudioContext and locks mouse so host/guest cursors stay in sync
              const emu: any = emulatorRef.current;
              if (!isMuted) {
                emu?.speaker_adapter?.audio_context?.resume?.().catch?.(() => {});
                virtualCdAudioRef.current?.unlock();
              }
              try {
                emu?.lock_mouse?.();
              } catch {
                // ignore pointer lock rejection
              }
            }
          }}
        >
          <div class="v86-text-layer" />
          <canvas class="v86-canvas-layer" />
        </div>

        {/* Dismissible Mount Hint Pill */}
        {bootPhase === "running" && showHintBanner && game && (
          <div class="absolute top-3 right-3 z-20 max-w-sm px-3 py-2 rounded-lg bg-gray-900/90 border border-sky-500/40 backdrop-blur text-[11px] text-gray-200 shadow-xl flex items-start gap-2.5">
            <div class="space-y-0.5">
              <div class="font-bold text-sky-300 flex items-center gap-1.5">
                <span>💿</span>
                <span>{game.title} 마운트됨</span>
              </div>
              {hasDDrive && (
                <div class="text-gray-300 font-mono text-[10px]">
                  부팅 완료 시 자동 실행 · 수동: <span class="text-emerald-300 font-bold">D:\</span>
                  {game.entry ? game.entry : ""}
                </div>
              )}
              {mountedCdromName && (
                <div class="text-gray-400 font-mono text-[10px]">
                  CD-ROM (E:\): {mountedCdromName}
                </div>
              )}
              <div class="text-[10px] text-gray-400 pt-0.5">
                세이브는 자동 동기화되며, 수동 동기화는 좌측 <span class="text-emerald-300">↑</span> 버튼을 사용하세요.
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowHintBanner(false)}
              class="text-gray-500 hover:text-gray-200 text-xs px-1"
              title="안내 닫기"
            >
              ✕
            </button>
          </div>
        )}

        {/* Loading / Booting Overlay */}
        {(bootPhase === "preparing" || bootPhase === "booting") && (
          <div class="absolute inset-0 z-20 flex flex-col items-center justify-center bg-gray-950/92 backdrop-blur-sm p-6 text-center">
            <div class="w-12 h-12 rounded-xl bg-sky-500/15 border border-sky-500/40 flex items-center justify-center mb-4 animate-pulse">
              <span class="font-mono font-black text-sky-400 text-sm">x86</span>
            </div>
            <h2 class="text-base font-bold text-gray-100 mb-1">{displayTitle}</h2>
            <p class="text-xs text-gray-400 font-mono mb-4">{statusMessage}</p>
            <div class="w-64 h-1.5 bg-gray-800 rounded-full overflow-hidden">
              <div
                class="h-full bg-sky-400 transition-all duration-300"
                style={{ width: `${Math.max(8, progressPct)}%` }}
              />
            </div>
            <p class="text-[11px] text-gray-500 mt-4 max-w-md">
              Windows 부팅 완료 후 좌측 <span class="text-sky-400 font-semibold">⚡ 스냅샷 저장</span>을 해두면 다음부터 1초 만에 바로 실행됩니다.
            </p>
          </div>
        )}

        {/* Error Overlay */}
        {bootPhase === "error" && (
          <div class="absolute inset-0 z-20 flex flex-col items-center justify-center bg-gray-950/95 p-6 text-center">
            <div class="max-w-md w-full p-5 rounded-xl border border-red-800/60 bg-red-950/30 space-y-3">
              <div class="text-2xl">⚠️</div>
              <h2 class="text-sm font-bold text-red-300">가상 머신을 시작하지 못했습니다</h2>
              <p class="text-xs text-red-200/80 leading-relaxed whitespace-pre-wrap">
                {errorMessage}
              </p>
              <button
                type="button"
                onClick={onExit}
                class="mt-2 px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-white text-xs font-semibold"
              >
                런처로 돌아가기
              </button>
            </div>
          </div>
        )}

        {/* Live Google Drive Disk Streaming Indicator */}
        {bootPhase === "running" && driveStreamBadge && (
          <div class="absolute top-3 left-3 z-20 px-3 py-1.5 rounded-lg bg-gray-900/90 border border-sky-500/40 backdrop-blur text-[11px] font-mono text-sky-300 shadow-lg flex items-center gap-2 pointer-events-none">
            <span class="w-2 h-2 rounded-full bg-sky-400 animate-ping" />
            <span>{driveStreamBadge}</span>
          </div>
        )}

        {/* Visual Save-State Slots Panel [F8] */}
        {game && bootPhase === "running" && slotsOpen && (
          <div
            class="absolute top-3 left-3 z-30 w-80 max-h-[calc(100%-1.5rem)] overflow-y-auto rounded-xl bg-gray-900/95 border border-gray-700/90 shadow-2xl backdrop-blur-md p-3.5 space-y-2.5 text-gray-100"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="flex items-center justify-between gap-2 pb-2 border-b border-gray-800">
              <div>
                <div class="text-xs font-bold text-sky-300 flex items-center gap-1.5">
                  <span>🗂️</span>
                  <span>스냅샷 슬롯</span>
                </div>
                <div class="text-[10px] font-mono text-gray-400 mt-0.5">
                  F5 저장 · F9 로드 · F6/F7 슬롯 · F8 닫기
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSlotsOpen(false)}
                class="text-gray-400 hover:text-white text-xs px-1.5 py-0.5 rounded bg-gray-800 hover:bg-gray-700"
              >
                ✕
              </button>
            </div>

            <div class="space-y-2">
              {SNAPSHOT_SLOTS.map((slot) => {
                const meta = slotsManifest[String(slot)];
                const isActive = activeSlot === slot;
                return (
                  <div
                    key={slot}
                    onClick={() => selectActiveSlot(slot, false)}
                    class={`rounded-lg border p-2 transition-colors cursor-pointer ${
                      isActive
                        ? "border-sky-500/80 bg-sky-500/10"
                        : "border-gray-800 bg-gray-950/70 hover:border-gray-700"
                    }`}
                  >
                    <div class="flex items-center gap-2.5">
                      {/* Mini thumbnail */}
                      <div class="w-16 h-12 rounded overflow-hidden bg-gray-900 border border-gray-800 shrink-0 flex items-center justify-center">
                        {meta?.thumbDataUrl ? (
                          <img
                            src={meta.thumbDataUrl}
                            alt={formatSlotName(slot)}
                            class="w-full h-full object-cover"
                          />
                        ) : (
                          <span class="text-[10px] font-mono text-gray-600">EMPTY</span>
                        )}
                      </div>

                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5">
                          <span class="text-xs font-bold text-gray-100">
                            {formatSlotName(slot)}
                          </span>
                          {isActive && (
                            <span class="px-1 py-0.2 rounded text-[9px] font-mono font-bold bg-sky-500 text-gray-950">
                              선택됨
                            </span>
                          )}
                        </div>
                        <div class="text-[10px] font-mono text-gray-400 truncate mt-0.5">
                          {meta
                            ? `${formatSlotDate(meta.savedAt)} · ${formatBytes(meta.bytes)}`
                            : "저장된 스냅샷 없음"}
                        </div>
                        <div class="flex items-center gap-1.5 mt-1.5">
                          <button
                            type="button"
                            disabled={isBusyAction}
                            onClick={(e) => {
                              e.stopPropagation();
                              selectActiveSlot(slot, false);
                              void handleSaveSlot(slot);
                            }}
                            class="px-2 py-0.5 rounded bg-sky-500/20 hover:bg-sky-500/35 border border-sky-500/40 text-sky-300 text-[10px] font-semibold disabled:opacity-40"
                          >
                            ⚡ 저장
                          </button>
                          <button
                            type="button"
                            disabled={isBusyAction || !meta}
                            onClick={(e) => {
                              e.stopPropagation();
                              selectActiveSlot(slot, false);
                              setSlotsOpen(false);
                              void handleLoadSlot(slot);
                            }}
                            class="px-2 py-0.5 rounded bg-violet-500/20 hover:bg-violet-500/35 border border-violet-500/40 text-violet-300 text-[10px] font-semibold disabled:opacity-35"
                          >
                            ⏪ 로드
                          </button>
                          {meta && (
                            <button
                              type="button"
                              disabled={isBusyAction}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleDeleteSlot(slot);
                              }}
                              class="ml-auto px-1.5 py-0.5 rounded bg-gray-800 hover:bg-red-900/60 text-gray-400 hover:text-red-300 text-[10px]"
                              title="슬롯 삭제"
                            >
                              🗑️
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div class="pt-2 border-t border-gray-800 flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={isBusyAction}
                onClick={() => {
                  setSlotsOpen(false);
                  void handleLoadSlot(-1);
                }}
                class="w-full py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 border border-gray-700 text-[11px] text-gray-200 font-medium transition-colors"
              >
                🔄 초기 타이틀 화면으로 복원
              </button>
            </div>
          </div>
        )}

        {/* Auto-Exit Banner when game process exits */}
        {autoExitBanner && (
          <div class="absolute bottom-6 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 px-4 py-2.5 rounded-xl bg-gray-900/95 border border-sky-500/50 shadow-2xl backdrop-blur text-xs text-gray-100">
            <span class="animate-pulse text-sky-400">🚪</span>
            <span>{autoExitBanner}</span>
            <button
              type="button"
              onClick={cancelAutoExit}
              class="px-2.5 py-1 rounded-md bg-gray-800 hover:bg-gray-700 border border-gray-600 text-[11px] font-semibold text-gray-200 transition-colors"
            >
              Windows에 머무르기
            </button>
          </div>
        )}

        {/* Toast Notification */}
        <div class={`toast ${toast.active ? "toast--active" : ""}`}>{toast.text}</div>
      </main>
    </div>
  );
}
