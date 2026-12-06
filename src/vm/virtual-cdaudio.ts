/* eslint-disable @typescript-eslint/no-explicit-any */
import type { CdAudioTrackInfo } from "../config/catalog";

const SECTORS_PER_SEC = 75;
const SECTORS_PER_MIN = 4500;
const PREGAP_SECTORS = 150; // 2-second Red Book lead-in pregap
const DATA_TRACK_SECTORS = 300; // 4 seconds for Track 1 ISO9660 data

const AUDIO_STATUS_PLAYING = 0x11;
const AUDIO_STATUS_PAUSED = 0x12;
const AUDIO_STATUS_COMPLETED = 0x13;
const AUDIO_STATUS_NO_STATUS = 0x15;

type AtapiInterceptFn = (dev: any, orig: () => any) => any;
const deviceInterceptors = new WeakMap<object, AtapiInterceptFn>();
const patchedProtos = new WeakSet<object>();

function ensurePrototypeHooked(dev: any): boolean {
  const proto = Object.getPrototypeOf(dev);
  if (!proto || typeof proto.atapi_handle !== "function") {
    return false;
  }
  if (!patchedProtos.has(proto)) {
    const origProtoHandle: (...args: any[]) => any = proto.atapi_handle;
    proto.atapi_handle = function dispatchedAtapiHandle(this: any) {
      const interceptor = deviceInterceptors.get(this);
      if (interceptor) {
        return interceptor(this, () => origProtoHandle.call(this));
      }
      return origProtoHandle.call(this);
    };
    patchedProtos.add(proto);
  }
  return true;
}

export interface VirtualCdAudioStatus {
  attached: boolean;
  audioStatus: number;
  currentTrack: number | null;
  currentFile: string | null;
  currentTimeSec: number;
  isAudioElementPlaying: boolean;
  muted: boolean;
  commandCounts: Record<string, number>;
  recentPlays: Array<{ op: string; startLba: number; endLba: number; resolvedTrack: number | null }>;
}

export interface VirtualCdAudioController {
  attach(emulator: any): boolean;
  ensureCdromInserted(emulator: any, isoBuffer: ArrayBuffer): void;
  setMuted(muted: boolean): void;
  setVmPaused(paused: boolean): void;
  unlock(): void;
  getStatus(): VirtualCdAudioStatus;
  destroy(): void;
}

interface LayoutTrack {
  track: number;
  isAudio: boolean;
  adrCtrl: number;
  startLba: number;
  lengthSectors: number;
  endLba: number;
  url?: string;
  fileName?: string;
  sourceInfo?: CdAudioTrackInfo;
}

function writeBothEndian32(view: DataView, offset: number, val: number) {
  view.setUint32(offset, val >>> 0, true);
  view.setUint32(offset + 4, val >>> 0, false);
}

function writeBothEndian16(view: DataView, offset: number, val: number) {
  view.setUint16(offset, val & 0xffff, true);
  view.setUint16(offset + 2, val & 0xffff, false);
}

function writeAsciiPadded(buf: Uint8Array, offset: number, length: number, text: string) {
  buf.fill(0x20, offset, offset + length);
  const clean = text.toUpperCase().replace(/[^A-Z0-9_ ]/g, "_");
  for (let i = 0; i < Math.min(length, clean.length); i++) {
    buf[offset + i] = clean.charCodeAt(i);
  }
}

function writeDirRecord(
  buf: Uint8Array,
  offset: number,
  extentLba: number,
  dataLen: number,
  flags: number,
  idByte: number,
) {
  const view = new DataView(buf.buffer, buf.byteOffset + offset, 34);
  buf[offset + 0] = 34; // Length of Directory Record
  buf[offset + 1] = 0; // Extended Attribute Record Length
  writeBothEndian32(view, 2, extentLba);
  writeBothEndian32(view, 10, dataLen);
  // Recording Date/Time: 1996-01-01 00:00:00 GMT
  buf[offset + 18] = 96;
  buf[offset + 19] = 1;
  buf[offset + 20] = 1;
  buf[offset + 21] = 0;
  buf[offset + 22] = 0;
  buf[offset + 23] = 0;
  buf[offset + 24] = 0;
  buf[offset + 25] = flags;
  buf[offset + 26] = 0;
  buf[offset + 27] = 0;
  writeBothEndian16(view, 28, 1); // Volume Sequence Number
  buf[offset + 32] = 1; // File Identifier Length
  buf[offset + 33] = idByte;
}

/**
 * Build a minimal, spec-compliant 64 KB (32-sector) ISO9660 image so Windows 98
 * mounts E: immediately with a valid filesystem while Track 2..N serve CD-Audio.
 */
export function buildMinimalIso9660(volumeLabel = "GAME_CD"): ArrayBuffer {
  const sectorSize = 2048;
  const totalSectors = 32;
  const iso = new Uint8Array(sectorSize * totalSectors);

  // Sector 16: Primary Volume Descriptor
  const pvdOff = 16 * sectorSize;
  const pvdView = new DataView(iso.buffer, pvdOff, sectorSize);
  iso[pvdOff + 0] = 0x01; // Primary Volume Descriptor
  iso.set([0x43, 0x44, 0x30, 0x30, 0x31], pvdOff + 1); // "CD001"
  iso[pvdOff + 6] = 0x01; // Version
  writeAsciiPadded(iso, pvdOff + 8, 32, "WIN32");
  writeAsciiPadded(iso, pvdOff + 40, 32, volumeLabel || "GAME_CD");
  writeBothEndian32(pvdView, 80, totalSectors);
  writeBothEndian16(pvdView, 120, 1); // Volume Set Size
  writeBothEndian16(pvdView, 124, 1); // Volume Sequence Number
  writeBothEndian16(pvdView, 128, sectorSize); // Logical Block Size
  writeBothEndian32(pvdView, 132, 10); // Path Table Size
  pvdView.setUint32(140, 19, true); // Type L Path Table sector
  pvdView.setUint32(148, 20, false); // Type M Path Table sector
  writeDirRecord(iso, pvdOff + 156, 18, sectorSize, 0x02, 0x00);
  writeAsciiPadded(iso, pvdOff + 190, 128, volumeLabel || "GAME_CD");
  writeAsciiPadded(iso, pvdOff + 318, 128, "WEB WINDOWS");
  writeAsciiPadded(iso, pvdOff + 446, 128, "WEB WINDOWS");
  writeAsciiPadded(iso, pvdOff + 574, 128, "VIRTUAL CDAUDIO");
  iso[pvdOff + 881] = 0x01; // File Structure Version

  // Sector 17: Volume Descriptor Set Terminator
  const termOff = 17 * sectorSize;
  iso[termOff + 0] = 0xff;
  iso.set([0x43, 0x44, 0x30, 0x30, 0x31], termOff + 1);
  iso[termOff + 6] = 0x01;

  // Sector 18: Root Directory Extent ('.' and '..')
  const rootOff = 18 * sectorSize;
  writeDirRecord(iso, rootOff + 0, 18, sectorSize, 0x02, 0x00);
  writeDirRecord(iso, rootOff + 34, 18, sectorSize, 0x02, 0x01);

  // Sector 19: L Path Table (little-endian)
  const lPathOff = 19 * sectorSize;
  const lView = new DataView(iso.buffer, lPathOff, 10);
  iso[lPathOff + 0] = 1; // Length of Dir ID
  iso[lPathOff + 1] = 0; // Extended Attr
  lView.setUint32(2, 18, true); // Extent Location
  lView.setUint16(6, 1, true); // Parent Dir Number
  iso[lPathOff + 8] = 0x00;

  // Sector 20: M Path Table (big-endian)
  const mPathOff = 20 * sectorSize;
  const mView = new DataView(iso.buffer, mPathOff, 10);
  iso[mPathOff + 0] = 1;
  iso[mPathOff + 1] = 0;
  mView.setUint32(2, 18, false);
  mView.setUint16(6, 1, false);
  iso[mPathOff + 8] = 0x00;

  return iso.buffer;
}

function lbaToMsf4(lba: number): [number, number, number, number] {
  const total = Math.max(0, Math.floor(lba)) + PREGAP_SECTORS;
  const m = Math.floor(total / SECTORS_PER_MIN);
  const s = Math.floor((total % SECTORS_PER_MIN) / SECTORS_PER_SEC);
  const f = total % SECTORS_PER_SEC;
  return [0, m & 0xff, s & 0xff, f & 0xff];
}

function lbaToRelMsf4(relLba: number): [number, number, number, number] {
  const total = Math.max(0, Math.floor(relLba));
  const m = Math.floor(total / SECTORS_PER_MIN);
  const s = Math.floor((total % SECTORS_PER_MIN) / SECTORS_PER_SEC);
  const f = total % SECTORS_PER_SEC;
  return [0, m & 0xff, s & 0xff, f & 0xff];
}

function lbaToBe4(lba: number): [number, number, number, number] {
  const v = Math.max(0, Math.floor(lba)) >>> 0;
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

function msfToLba(m: number, s: number, f: number): number {
  return Math.max(0, m * SECTORS_PER_MIN + s * SECTORS_PER_SEC + f - PREGAP_SECTORS);
}

function completeAtapiDataIn(dev: any, payload: Uint8Array, allocLen: number) {
  const outLen = Math.min(allocLen, payload.length);
  if (outLen <= 0) {
    completeAtapiNoData(dev);
    return;
  }
  dev.data_allocate(outLen);
  dev.data.set(payload.subarray(0, outLen));
  dev.data_end = dev.data_length;
  dev.status_reg = 88; // DRDY | DSC | DRQ
  dev.sector_count_reg = (dev.sector_count_reg & -8) | 2;
  dev.push_irq();
}

function completeAtapiNoData(dev: any) {
  dev.data_allocate(0);
  dev.data_end = 0;
  dev.status_reg = 80; // DRDY | DSC
  dev.sector_count_reg = (dev.sector_count_reg & -8) | 3;
  dev.push_irq();
}

function completeAtapiCheckCondition(dev: any, senseKey: number, addSense: number) {
  dev.atapi_check_condition_response(senseKey, addSense);
  dev.push_irq();
}

function buildTrackLayout(tracks: CdAudioTrackInfo[]): {
  layout: LayoutTrack[];
  leadOutLba: number;
  firstTrack: number;
  lastTrack: number;
} {
  const sorted = [...tracks].sort((a, b) => a.track - b.track);
  const layout: LayoutTrack[] = [];

  // Track 1: ISO9660 Data Track (Mixed-Mode CD)
  let cursorLba = 0;
  const hasExplicitTrack1 = sorted.some((t) => t.track === 1);
  if (!hasExplicitTrack1) {
    layout.push({
      track: 1,
      isAudio: false,
      adrCtrl: 0x14, // ADR=1, Data
      startLba: 0,
      lengthSectors: DATA_TRACK_SECTORS,
      endLba: DATA_TRACK_SECTORS,
    });
    cursorLba = DATA_TRACK_SECTORS;
  }

  for (const t of sorted) {
    const lengthSectors = Math.max(SECTORS_PER_SEC, Math.round((t.durationSec || 180) * SECTORS_PER_SEC));
    layout.push({
      track: t.track,
      isAudio: true,
      adrCtrl: 0x10, // ADR=1, Audio 2-channel without pre-emphasis
      startLba: cursorLba,
      lengthSectors,
      endLba: cursorLba + lengthSectors,
      url: t.url,
      fileName: t.fileName,
      sourceInfo: t,
    });
    cursorLba += lengthSectors;
  }

  return {
    layout,
    leadOutLba: cursorLba,
    firstTrack: layout[0]?.track ?? 1,
    lastTrack: layout[layout.length - 1]?.track ?? 1,
  };
}

function buildModeSensePage0E(): Uint8Array {
  // CD-ROM Audio Control Page (Page 0x0E, 16 bytes)
  const p = new Uint8Array(16);
  p[0] = 0x0e;
  p[1] = 0x0e;
  p[2] = 0x04; // IMMED=1, SOTC=0
  p[8] = 0x01; // Output port 0 -> channel 0
  p[9] = 0xff; // Volume 0 = max
  p[10] = 0x02; // Output port 1 -> channel 1
  p[11] = 0xff; // Volume 1 = max
  return p;
}

function buildModeSensePage2A(): Uint8Array {
  // CD/DVD Capabilities and Mechanical Status Page (Page 0x2A, 24 bytes)
  const p = new Uint8Array(24);
  p[0] = 0x2a;
  p[1] = 0x16;
  p[2] = 0x01; // CD-R read
  p[3] = 0x00;
  p[4] = 0x01; // AudioPlay supported!
  p[5] = 0x01; // CD-DA commands accurate
  p[6] = 0x29; // Tray loading, Eject, Lock
  p[7] = 0x03; // Separate channel volume & mute
  p[8] = 0x02;
  p[9] = 0xc2; // Max speed (~4x)
  p[10] = 0x01;
  p[11] = 0x00; // 256 volume levels
  p[12] = 0x00;
  p[13] = 0x80; // 128 KB buffer
  p[14] = 0x02;
  p[15] = 0xc2; // Current speed
  return p;
}

/**
 * Create a virtual Red Book CD-Audio controller that intercepts v86 ATAPI CD-Audio
 * commands on the emulated SONY CD-ROM drive and streams tracks via HTMLAudioElement.
 */
export function createVirtualCdAudio(
  tracks: CdAudioTrackInfo[],
  options?: {
    initialMuted?: boolean;
    onTrackChange?: (track: { track: number; fileName: string } | null) => void;
    resolveTrackUrl?: (track: CdAudioTrackInfo) => Promise<string>;
  },
): VirtualCdAudioController {
  const { layout, leadOutLba, firstTrack, lastTrack } = buildTrackLayout(tracks);
  const audioTracks = layout.filter((t) => t.isAudio);

  const audio = new Audio();
  audio.preload = "auto";
  audio.muted = Boolean(options?.initialMuted);
  audio.volume = 1.0;

  let destroyed = false;
  let vmPaused = false;
  let guestPaused = false;
  let pendingUnlockPlay = false;
  let audioStatus = AUDIO_STATUS_NO_STATUS;
  let currentTrack: LayoutTrack | null = null;
  let playStartLba = 0;
  let playEndLba = leadOutLba;
  let playStartWallMs = 0;
  let pausedLba = 0;
  let hookedDev: any = null;

  const commandCounts: Record<string, number> = {};
  const recentPlays: Array<{ op: string; startLba: number; endLba: number; resolvedTrack: number | null }> = [];
  const bumpCmd = (op: number) => {
    const key = "0x" + op.toString(16).toUpperCase().padStart(2, "0");
    commandCounts[key] = (commandCounts[key] || 0) + 1;
  };

  function notifyTrack(t: LayoutTrack | null) {
    options?.onTrackChange?.(
      t && t.fileName ? { track: t.track, fileName: t.fileName } : null,
    );
  }

  function findTrackForLba(lba: number): LayoutTrack | null {
    for (const t of layout) {
      if (lba >= t.startLba && lba < t.endLba) {
        return t;
      }
    }
    // If LBA is slightly inside pregap before first audio track, snap to first audio track
    if (audioTracks.length > 0 && lba < audioTracks[0].startLba) {
      return audioTracks[0];
    }
    return null;
  }

  function computeCurrentLba(): number {
    if (!currentTrack) return pausedLba;
    if (audioStatus === AUDIO_STATUS_PAUSED) return pausedLba;
    if (audioStatus === AUDIO_STATUS_COMPLETED) return playEndLba;
    if (audioStatus !== AUDIO_STATUS_PLAYING) return pausedLba;

    let offsetSec = 0;
    if (audio.readyState >= 2 && !audio.paused && Number.isFinite(audio.currentTime)) {
      offsetSec = audio.currentTime;
    } else if (playStartWallMs > 0) {
      offsetSec = Math.max(0, (playStartLba - currentTrack.startLba) / SECTORS_PER_SEC) +
        Math.max(0, (performance.now() - playStartWallMs) / 1000);
    }
    return Math.min(playEndLba, currentTrack.startLba + Math.floor(offsetSec * SECTORS_PER_SEC));
  }

  function attemptAudioPlay() {
    if (destroyed || vmPaused || guestPaused || audioStatus !== AUDIO_STATUS_PLAYING) return;
    const p = audio.play();
    if (p && typeof p.catch === "function") {
      p.then(() => {
        pendingUnlockPlay = false;
      }).catch(() => {
        pendingUnlockPlay = true;
      });
    }
  }

  let loadGen = 0;

  function loadAndPlayTrack(track: LayoutTrack, offsetSec: number) {
    if (destroyed || !track.url) return;
    currentTrack = track;
    notifyTrack(track);

    const myGen = ++loadGen;
    const clampedOffset = Math.max(0, offsetSec);

    const applyResolvedUrl = (rawUrl: string) => {
      if (destroyed || myGen !== loadGen || currentTrack !== track || audioStatus !== AUDIO_STATUS_PLAYING) {
        return;
      }
      const targetUrl = rawUrl.startsWith("blob:")
        ? rawUrl
        : new URL(rawUrl, window.location.href).href;

      const startPlayback = () => {
        if (destroyed || myGen !== loadGen || currentTrack !== track || audioStatus !== AUDIO_STATUS_PLAYING) {
          return;
        }
        try {
          if (Math.abs(audio.currentTime - clampedOffset) > 0.25) {
            audio.currentTime = clampedOffset;
          }
        } catch {
          // Ignore seek error before metadata
        }
        attemptAudioPlay();
      };

      if (audio.src !== targetUrl) {
        audio.src = targetUrl;
        audio.load();
        if (clampedOffset > 0.1) {
          audio.addEventListener("loadedmetadata", startPlayback, { once: true });
        }
        attemptAudioPlay();
      } else {
        startPlayback();
      }
    };

    if (options?.resolveTrackUrl && track.sourceInfo && track.url.startsWith("gdrive://")) {
      options
        .resolveTrackUrl(track.sourceInfo)
        .then(applyResolvedUrl)
        .catch((err) => {
          console.warn("[VirtualCdAudio] Failed to resolve Drive track URL:", err);
        });
    } else {
      applyResolvedUrl(track.url);
    }
  }

  function startPlayRange(startLba: number, endLba: number): boolean {
    if (audioTracks.length === 0) return false;
    let track = findTrackForLba(startLba);
    if (!track || !track.isAudio) {
      // If guest requested audio starting at LBA 0 (Track 1) or pregap, use first audio track
      if (startLba <= DATA_TRACK_SECTORS && audioTracks.length > 0) {
        track = audioTracks[0];
        startLba = track.startLba;
      } else {
        return false;
      }
    }

    const effectiveEnd = Math.min(leadOutLba, Math.max(startLba + SECTORS_PER_SEC, endLba));
    playStartLba = startLba;
    playEndLba = effectiveEnd;
    playStartWallMs = performance.now();
    pausedLba = startLba;
    guestPaused = false;
    audioStatus = AUDIO_STATUS_PLAYING;

    const offsetSec = Math.max(0, (startLba - track.startLba) / SECTORS_PER_SEC);
    loadAndPlayTrack(track, offsetSec);
    return true;
  }

  function stopPlayback(completed: boolean) {
    audioStatus = completed ? AUDIO_STATUS_COMPLETED : AUDIO_STATUS_NO_STATUS;
    guestPaused = false;
    pendingUnlockPlay = false;
    pausedLba = completed ? playEndLba : computeCurrentLba();
    try {
      audio.pause();
    } catch {
      // ignore
    }
    if (!completed) {
      currentTrack = null;
      notifyTrack(null);
    }
  }

  audio.addEventListener("ended", () => {
    if (destroyed || audioStatus !== AUDIO_STATUS_PLAYING || !currentTrack) return;
    // Check if play range continues into the next audio track
    const nextTrack = layout.find((t) => t.isAudio && t.track === currentTrack!.track + 1);
    if (nextTrack && playEndLba > nextTrack.startLba + SECTORS_PER_SEC) {
      playStartLba = nextTrack.startLba;
      playStartWallMs = performance.now();
      loadAndPlayTrack(nextTrack, 0);
      return;
    }
    stopPlayback(true);
  });

  audio.addEventListener("timeupdate", () => {
    if (destroyed || audioStatus !== AUDIO_STATUS_PLAYING || !currentTrack) return;
    const curLba = currentTrack.startLba + Math.floor(audio.currentTime * SECTORS_PER_SEC);
    // Stop early only if playEndLba is meaningfully before this track's end
    if (playEndLba < currentTrack.endLba - SECTORS_PER_SEC && curLba >= playEndLba) {
      stopPlayback(true);
    }
  });

  function handleReadToc(dev: any, cmd: Uint8Array, callOrig: () => any) {
    const msf = (cmd[1] & 2) !== 0;
    const format = (cmd[2] & 0x0f) || ((cmd[9] >> 6) & 0x03);
    const startTrack = cmd[6];
    const allocLen = (cmd[7] << 8) | cmd[8];

    dev.atapi_sense_key = 0;
    dev.atapi_add_sense = 0;

    if (format === 0) {
      const descriptors: number[] = [];
      if (startTrack === 0xaa) {
        const addr = msf ? lbaToMsf4(leadOutLba) : lbaToBe4(leadOutLba);
        descriptors.push(0x00, 0x10, 0xaa, 0x00, addr[0], addr[1], addr[2], addr[3]);
      } else {
        if (startTrack > lastTrack) {
          completeAtapiCheckCondition(dev, 5, 36);
          return;
        }
        for (const t of layout) {
          if (t.track < startTrack) continue;
          const addr = msf ? lbaToMsf4(t.startLba) : lbaToBe4(t.startLba);
          descriptors.push(0x00, t.adrCtrl, t.track & 0xff, 0x00, addr[0], addr[1], addr[2], addr[3]);
        }
        const leadAddr = msf ? lbaToMsf4(leadOutLba) : lbaToBe4(leadOutLba);
        descriptors.push(0x00, 0x10, 0xaa, 0x00, leadAddr[0], leadAddr[1], leadAddr[2], leadAddr[3]);
      }

      const dataLen = descriptors.length + 2; // includes firstTrack + lastTrack bytes
      const resp = new Uint8Array(4 + descriptors.length);
      resp[0] = (dataLen >> 8) & 0xff;
      resp[1] = dataLen & 0xff;
      resp[2] = firstTrack & 0xff;
      resp[3] = lastTrack & 0xff;
      resp.set(descriptors, 4);
      completeAtapiDataIn(dev, resp, allocLen);
      return;
    }

    if (format === 1) {
      // Session Information: single session, first track = Track 1
      const t1 = layout[0];
      const addr = msf ? lbaToMsf4(t1?.startLba ?? 0) : lbaToBe4(t1?.startLba ?? 0);
      const resp = new Uint8Array([
        0x00, 0x0a,
        0x01, 0x01,
        0x00, t1?.adrCtrl ?? 0x14, t1?.track ?? 1, 0x00,
        addr[0], addr[1], addr[2], addr[3],
      ]);
      completeAtapiDataIn(dev, resp, allocLen);
      return;
    }

    // Fallback to original v86 handler for other TOC formats
    callOrig();
  }

  function handleReadSubChannel(dev: any, cmd: Uint8Array, callOrig: () => any) {
    const msf = (cmd[1] & 2) !== 0;
    const subq = (cmd[2] & 0x40) !== 0;
    const format = cmd[3];
    const allocLen = (cmd[7] << 8) | cmd[8];

    dev.atapi_sense_key = 0;
    dev.atapi_add_sense = 0;

    // Update completion state if wall-clock/audio reached endLba
    const curLba = computeCurrentLba();
    if (
      audioStatus === AUDIO_STATUS_PLAYING &&
      currentTrack &&
      playEndLba < currentTrack.endLba - SECTORS_PER_SEC &&
      curLba >= playEndLba
    ) {
      stopPlayback(true);
    }

    if (!subq) {
      const resp = new Uint8Array([0x00, audioStatus, 0x00, 0x00]);
      completeAtapiDataIn(dev, resp, allocLen);
      return;
    }

    if (format === 0x01 || format === 0x00) {
      const track = currentTrack || findTrackForLba(curLba) || layout[0];
      const relLba = track ? Math.max(0, curLba - track.startLba) : 0;
      const absAddr = msf ? lbaToMsf4(curLba) : lbaToBe4(curLba);
      const relAddr = msf ? lbaToRelMsf4(relLba) : lbaToBe4(relLba);
      const resp = new Uint8Array(16);
      resp[0] = 0x00;
      resp[1] = audioStatus;
      resp[2] = 0x00;
      resp[3] = 12; // Sub-channel data length
      resp[4] = 0x01; // CD-ROM Current Position
      resp[5] = track?.adrCtrl ?? 0x10;
      resp[6] = track?.track ?? 1;
      resp[7] = 0x01; // Index 1
      resp[8] = absAddr[0];
      resp[9] = absAddr[1];
      resp[10] = absAddr[2];
      resp[11] = absAddr[3];
      resp[12] = relAddr[0];
      resp[13] = relAddr[1];
      resp[14] = relAddr[2];
      resp[15] = relAddr[3];
      completeAtapiDataIn(dev, resp, allocLen);
      return;
    }

    if (format === 0x02 || format === 0x03) {
      const resp = new Uint8Array(24);
      resp[1] = audioStatus;
      resp[3] = 20;
      resp[4] = format;
      completeAtapiDataIn(dev, resp, allocLen);
      return;
    }

    callOrig();
  }

  function handleModeSense10(dev: any, cmd: Uint8Array): boolean {
    const pageCode = cmd[2] & 0x3f;
    const allocLen = (cmd[7] << 8) | cmd[8];

    let pages: Uint8Array;
    if (pageCode === 0x2a) {
      pages = buildModeSensePage2A();
    } else if (pageCode === 0x0e) {
      pages = buildModeSensePage0E();
    } else if (pageCode === 0x3f) {
      const p0e = buildModeSensePage0E();
      const p2a = buildModeSensePage2A();
      pages = new Uint8Array(p0e.length + p2a.length);
      pages.set(p0e, 0);
      pages.set(p2a, p0e.length);
    } else {
      return false;
    }

    dev.atapi_sense_key = 0;
    dev.atapi_add_sense = 0;

    const totalLen = 8 + pages.length;
    const modeDataLen = totalLen - 2;
    const resp = new Uint8Array(totalLen);
    resp[0] = (modeDataLen >> 8) & 0xff;
    resp[1] = modeDataLen & 0xff;
    resp[2] = 0x03; // 120mm CD-ROM data + audio (mixed mode)
    resp.set(pages, 8);
    completeAtapiDataIn(dev, resp, allocLen);
    return true;
  }

  function attach(emulator: any): boolean {
    const dev =
      emulator?.v86?.cpu?.devices?.cdrom ||
      emulator?.v86?.cpu?.devices?.ide?.secondary?.master;
    if (!dev || typeof dev.atapi_handle !== "function") {
      return false;
    }
    if (!ensurePrototypeHooked(dev)) {
      return false;
    }
    if (hookedDev === dev) {
      return true;
    }

    if (hookedDev) {
      deviceInterceptors.delete(hookedDev);
    }
    hookedDev = dev;

    deviceInterceptors.set(dev, (targetDev, callOrig) => {
      const cmd = new Uint8Array(targetDev.data.subarray(0, 12));
      const op = cmd[0];

      // Let v86 handle Unit Attention (medium_changed) and Missing Medium natively
      if ((targetDev.medium_changed && targetDev.buffer && op !== 3 && op !== 18) || !targetDev.buffer) {
        return callOrig();
      }

      switch (op) {
        case 0x43: // READ TOC
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          handleReadToc(targetDev, cmd, callOrig);
          return;

        case 0x42: // READ SUB-CHANNEL
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          handleReadSubChannel(targetDev, cmd, callOrig);
          return;

        case 0x47: { // PLAY AUDIO MSF
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          targetDev.atapi_sense_key = 0;
          targetDev.atapi_add_sense = 0;
          const startLba = msfToLba(cmd[3], cmd[4], cmd[5]);
          const endLba = msfToLba(cmd[6], cmd[7], cmd[8]);
          const ok = startPlayRange(startLba, endLba);
          recentPlays.push({
            op: `0x47(${cmd[3]}:${cmd[4]}:${cmd[5]}->${cmd[6]}:${cmd[7]}:${cmd[8]})`,
            startLba,
            endLba,
            resolvedTrack: currentTrack?.track ?? null,
          });
          if (recentPlays.length > 10) recentPlays.shift();
          if (ok) {
            completeAtapiNoData(targetDev);
          } else {
            completeAtapiCheckCondition(targetDev, 5, 36);
          }
          return;
        }

        case 0x45: { // PLAY AUDIO (10)
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          targetDev.atapi_sense_key = 0;
          targetDev.atapi_add_sense = 0;
          const startLba = ((cmd[2] << 24) | (cmd[3] << 16) | (cmd[4] << 8) | cmd[5]) >>> 0;
          const len = (cmd[7] << 8) | cmd[8];
          if (len === 0) {
            completeAtapiNoData(targetDev);
          } else if (startPlayRange(startLba, startLba + len)) {
            completeAtapiNoData(targetDev);
          } else {
            completeAtapiCheckCondition(targetDev, 5, 36);
          }
          return;
        }

        case 0xa5: { // PLAY AUDIO (12)
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          targetDev.atapi_sense_key = 0;
          targetDev.atapi_add_sense = 0;
          const startLba = ((cmd[2] << 24) | (cmd[3] << 16) | (cmd[4] << 8) | cmd[5]) >>> 0;
          const len = ((cmd[6] << 24) | (cmd[7] << 16) | (cmd[8] << 8) | cmd[9]) >>> 0;
          if (len === 0) {
            completeAtapiNoData(targetDev);
          } else if (startPlayRange(startLba, startLba + len)) {
            completeAtapiNoData(targetDev);
          } else {
            completeAtapiCheckCondition(targetDev, 5, 36);
          }
          return;
        }

        case 0x48: { // PLAY AUDIO TRACK/INDEX
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          targetDev.atapi_sense_key = 0;
          targetDev.atapi_add_sense = 0;
          const st = layout.find((t) => t.track === cmd[4]);
          const et = layout.find((t) => t.track === cmd[7]) || st;
          if (st && et && startPlayRange(st.startLba, et.endLba)) {
            completeAtapiNoData(targetDev);
          } else {
            completeAtapiCheckCondition(targetDev, 5, 36);
          }
          return;
        }

        case 0x4b: { // PAUSE / RESUME
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          targetDev.atapi_sense_key = 0;
          targetDev.atapi_add_sense = 0;
          const resume = (cmd[8] & 1) !== 0;
          if (resume) {
            if (audioStatus === AUDIO_STATUS_PAUSED && currentTrack) {
              guestPaused = false;
              audioStatus = AUDIO_STATUS_PLAYING;
              playStartWallMs = performance.now();
              playStartLba = pausedLba;
              attemptAudioPlay();
            }
          } else {
            if (audioStatus === AUDIO_STATUS_PLAYING) {
              pausedLba = computeCurrentLba();
              guestPaused = true;
              audioStatus = AUDIO_STATUS_PAUSED;
              try {
                audio.pause();
              } catch {
                // ignore
              }
            }
          }
          completeAtapiNoData(targetDev);
          return;
        }

        case 0x4e: // STOP PLAY / SCAN
          bumpCmd(op);
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          targetDev.atapi_sense_key = 0;
          targetDev.atapi_add_sense = 0;
          stopPlayback(false);
          completeAtapiNoData(targetDev);
          return;

        case 0x1b: { // START / STOP UNIT
          const loEjStart = cmd[4] & 3;
          if (loEjStart === 0 || loEjStart === 2) {
            bumpCmd(op);
            stopPlayback(false);
          }
          return callOrig();
        }

        case 0x5a: // MODE SENSE (10)
          targetDev.data_pointer = 0;
          targetDev.current_atapi_command = op;
          if (handleModeSense10(targetDev, cmd)) {
            bumpCmd(op);
            return;
          }
          return callOrig();

        default:
          return callOrig();
      }
    });

    return true;
  }

  function ensureCdromInserted(emulator: any, isoBuffer: ArrayBuffer) {
    const dev =
      emulator?.v86?.cpu?.devices?.cdrom ||
      emulator?.v86?.cpu?.devices?.ide?.secondary?.master;
    if (dev && !dev.buffer && typeof emulator?.set_cdrom === "function") {
      void emulator.set_cdrom({ buffer: isoBuffer });
    }
  }

  return {
    attach,
    ensureCdromInserted,
    setMuted(muted: boolean) {
      audio.muted = muted;
    },
    setVmPaused(paused: boolean) {
      vmPaused = paused;
      if (paused) {
        if (!audio.paused) {
          pausedLba = computeCurrentLba();
          try {
            audio.pause();
          } catch {
            // ignore
          }
        }
      } else if (audioStatus === AUDIO_STATUS_PLAYING && !guestPaused) {
        playStartWallMs = performance.now();
        playStartLba = pausedLba;
        attemptAudioPlay();
      }
    },
    unlock() {
      if (pendingUnlockPlay || (audioStatus === AUDIO_STATUS_PLAYING && !vmPaused && !guestPaused && audio.paused)) {
        attemptAudioPlay();
      }
    },
    getStatus(): VirtualCdAudioStatus {
      return {
        attached: Boolean(hookedDev),
        audioStatus,
        currentTrack: currentTrack?.track ?? null,
        currentFile: currentTrack?.fileName ?? null,
        currentTimeSec: Number.isFinite(audio.currentTime) ? Number(audio.currentTime.toFixed(2)) : 0,
        isAudioElementPlaying: !audio.paused && audio.readyState >= 2,
        muted: audio.muted,
        commandCounts: { ...commandCounts },
        recentPlays: [...recentPlays],
      };
    },
    destroy() {
      destroyed = true;
      try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {
        // ignore
      }
      if (hookedDev) {
        deviceInterceptors.delete(hookedDev);
      }
      hookedDev = null;
      notifyTrack(null);
    },
  };
}
