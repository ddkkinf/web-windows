/* eslint-disable @typescript-eslint/no-explicit-any */
import fileDialog from "file-dialog";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  LaunchSession,
  OsImageConfig,
  WindowsGameConfig,
  fetchLocalWindowsCatalog,
  formatBytes,
} from "../config/catalog";
import {
  clearPersistedRootDirHandle,
  hasFileSystemAccessApi,
  loadPersistedRootDirHandle,
  scanWindowsDirectoryHandle,
} from "../fs/browser-local-dir";

export interface LauncherProps {
  onLaunch: (session: LaunchSession) => void;
}

export function Launcher({ onLaunch }: LauncherProps) {
  const [osImages, setOsImages] = useState<OsImageConfig[]>([]);
  const [customOsImages, setCustomOsImages] = useState<OsImageConfig[]>([]);
  const [games, setGames] = useState<WindowsGameConfig[]>([]);
  const [displayDir, setDisplayDir] = useState<string>("~/games/windows");
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isUsingBrowserDir, setIsUsingBrowserDir] = useState<boolean>(false);
  const [isStaticHost, setIsStaticHost] = useState<boolean>(false);
  const [activeRootHandle, setActiveRootHandle] = useState<any | null>(null);
  const [savedHandlePrompt, setSavedHandlePrompt] = useState<any | null>(null);

  // VM Hardware settings
  const [selectedOsId, setSelectedOsId] = useState<string>("");
  const [ramMb, setRamMb] = useState<number>(64);
  const [vgaRamMb, setVgaRamMb] = useState<number>(8);
  const [entryOverrides, setEntryOverrides] = useState<Record<string, string>>({});

  // Search & Category filter
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedFilter, setSelectedFilter] = useState<"all" | "folder" | "cdrom" | "standalone">("all");

  // Modals
  const [showGuideModal, setShowGuideModal] = useState<boolean>(false);
  const [showDirectModal, setShowDirectModal] = useState<boolean>(false);
  const [directDiskFile, setDirectDiskFile] = useState<File | null>(null);
  const [directCdromFile, setDirectCdromFile] = useState<File | null>(null);
  const [directTitle, setDirectTitle] = useState<string>("");

  const allOsImages = useMemo(
    () => [...customOsImages, ...osImages],
    [customOsImages, osImages],
  );

  const activeOs = useMemo(() => {
    if (allOsImages.length === 0) return null;
    return (
      allOsImages.find((o) => o.id === selectedOsId) ||
      allOsImages.find((o) => o.kind === "hda") ||
      allOsImages[0]
    );
  }, [allOsImages, selectedOsId]);

  useEffect(() => {
    if (activeOs && !selectedOsId) {
      setSelectedOsId(activeOs.id);
      setRamMb(activeOs.recommendedRamMb || 64);
    }
  }, [activeOs, selectedOsId]);

  const loadCatalog = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      if (activeRootHandle) {
        const scanned = await scanWindowsDirectoryHandle(activeRootHandle);
        setOsImages(scanned.osImages);
        setGames(scanned.games);
        setDisplayDir(`로컬 폴더: ${scanned.displayDir}`);
        setIsUsingBrowserDir(true);
        return;
      }

      const data = await fetchLocalWindowsCatalog();
      setOsImages(data.osImages);
      setGames(data.games);
      setDisplayDir(data.displayDir || "~/games/windows");
      setIsStaticHost(Boolean(data.isStaticHost));
      setIsUsingBrowserDir(false);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : "로컬 Windows 게임 디렉터리를 읽는 중 오류가 발생했습니다.",
      );
    } finally {
      setIsLoading(false);
    }
  }, [activeRootHandle]);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  // Restore persisted FileSystemDirectoryHandle if previously linked
  useEffect(() => {
    let mounted = true;
    (async () => {
      if (!hasFileSystemAccessApi()) return;
      const persisted = await loadPersistedRootDirHandle();
      if (!persisted || !mounted) return;
      try {
        const perm = await persisted.queryPermission?.({ mode: "readwrite" });
        if (perm === "granted") {
          setActiveRootHandle(persisted);
        } else {
          setSavedHandlePrompt(persisted);
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const handlePickLocalFolder = useCallback(async () => {
    setLoadError(null);
    if (!hasFileSystemAccessApi()) {
      setLoadError(
        "현재 브라우저는 File System Access API를 지원하지 않습니다. Chrome 또는 Edge를 사용하거나 로컬 개발 서버(npm run dev)로 실행해 주세요.",
      );
      return;
    }
    try {
      const handle = await (window as any).showDirectoryPicker({
        id: "windows-games",
        mode: "readwrite",
      });
      setIsLoading(true);
      const scanned = await scanWindowsDirectoryHandle(handle);
      setActiveRootHandle(handle);
      setSavedHandlePrompt(null);
      setOsImages(scanned.osImages);
      setGames(scanned.games);
      setDisplayDir(`로컬 폴더: ${scanned.displayDir}`);
      setIsUsingBrowserDir(true);
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        setLoadError(err instanceof Error ? err.message : "로컬 폴더 열기 실패");
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  const handleReconnectSavedFolder = useCallback(async () => {
    if (!savedHandlePrompt) return;
    try {
      const perm = await savedHandlePrompt.requestPermission({ mode: "readwrite" });
      if (perm === "granted") {
        setActiveRootHandle(savedHandlePrompt);
        setSavedHandlePrompt(null);
      }
    } catch {
      // ignore
    }
  }, [savedHandlePrompt]);

  const handleResetFolder = useCallback(async () => {
    await clearPersistedRootDirHandle();
    setActiveRootHandle(null);
    setSavedHandlePrompt(null);
    setIsUsingBrowserDir(false);
  }, []);

  const handlePickCustomOsImage = useCallback(async () => {
    const files = await fileDialog({ accept: ".img,.vhd,.iso,.flp,.ima,.bin" });
    if (!files || !files[0]) return;
    const f = files[0];
    const ext = f.name.slice(f.name.lastIndexOf(".")).toLowerCase();
    const kind: "hda" | "cdrom" | "fda" =
      ext === ".iso" ? "cdrom" : ext === ".flp" || ext === ".ima" || f.size <= 2_949_120 ? "fda" : "hda";
    const lower = f.name.toLowerCase();
    const recommendedRamMb = lower.includes("95") ? 64 : lower.includes("31") || lower.includes("dos") ? 32 : 128;

    const item: OsImageConfig = {
      id: `custom_${f.name}_${f.size}`,
      name: `직접 선택: ${f.name}`,
      fileName: f.name,
      size: f.size,
      kind,
      recommendedRamMb,
      file: f,
      localPath: f.name,
      hasSnapshot: false,
      sourceType: "custom-file",
    };

    setCustomOsImages((prev) => [item, ...prev.filter((p) => p.id !== item.id)]);
    setSelectedOsId(item.id);
    setRamMb(recommendedRamMb);
  }, []);

  const handleLaunchGame = useCallback(
    (game: WindowsGameConfig, restoreSnapshot = false) => {
      const chosenEntry = entryOverrides[game.id] || game.entry;

      const targetOs =
        game.bootMode === "standalone-hda"
          ? null
          : (game.osImage
              ? allOsImages.find((o) => o.fileName.toLowerCase() === game.osImage!.toLowerCase())
              : null) || activeOs;

      if (game.bootMode === "os-plus-hdb" && !targetOs) {
        setLoadError(
          `게임을 실행하려면 Windows OS 디스크 이미지(예: win98.img)가 필요합니다. ~/games/windows/_os/ 폴더에 .img를 넣거나 상단에서 직접 선택해 주세요.`,
        );
        return;
      }

      onLaunch({
        game: { ...game, entry: chosenEntry },
        osImage: targetOs,
        ramMb: game.ramMb || ramMb,
        vgaRamMb: game.vgaRamMb || vgaRamMb,
        restoreSnapshot,
        snapshotKind: restoreSnapshot ? "game" : undefined,
      });
    },
    [allOsImages, activeOs, entryOverrides, ramMb, vgaRamMb, onLaunch],
  );

  const handleLaunchOsDesktop = useCallback(
    (restoreSnapshot = false) => {
      if (!activeOs) {
        setLoadError("먼저 부팅할 Windows OS 이미지(.img / .iso)를 선택해 주세요.");
        return;
      }
      onLaunch({
        game: null,
        osImage: activeOs,
        ramMb,
        vgaRamMb,
        restoreSnapshot,
        snapshotKind: restoreSnapshot ? "os" : undefined,
      });
    },
    [activeOs, ramMb, vgaRamMb, onLaunch],
  );

  const handleDirectBootSubmit = useCallback(() => {
    if (!directDiskFile && !directCdromFile) return;

    if (directDiskFile) {
      const ext = directDiskFile.name.slice(directDiskFile.name.lastIndexOf(".")).toLowerCase();
      const isFloppy = ext === ".flp" || ext === ".ima" || directDiskFile.size <= 2_949_120;
      if (isFloppy) {
        onLaunch({
          game: null,
          osImage: {
            id: `direct_${directDiskFile.name}`,
            name: directTitle || directDiskFile.name,
            fileName: directDiskFile.name,
            size: directDiskFile.size,
            kind: "fda",
            recommendedRamMb: ramMb,
            file: directDiskFile,
            localPath: directDiskFile.name,
            hasSnapshot: false,
            sourceType: "custom-file",
          },
          ramMb,
          vgaRamMb,
          restoreSnapshot: false,
        });
        return;
      }

      const customGame: WindowsGameConfig = {
        id: `direct_${Date.now()}`,
        title: directTitle || directDiskFile.name.replace(/\.[^.]+$/, ""),
        genre: "직접 마운트 디스크",
        executables: [],
        standaloneDiskFile: directDiskFile.name,
        standaloneDiskSize: directDiskFile.size,
        customDiskFile: directDiskFile,
        customCdromFile: directCdromFile || undefined,
        cdromFile: directCdromFile?.name,
        cdromSize: directCdromFile?.size,
        hasFolderFiles: false,
        folderFilesSize: 0,
        bootMode: "standalone-hda",
        sourceType: "custom-image",
        localPath: directDiskFile.name,
        totalSize: directDiskFile.size + (directCdromFile?.size || 0),
        hasSnapshot: false,
      };
      onLaunch({
        game: customGame,
        osImage: null,
        ramMb,
        vgaRamMb,
        restoreSnapshot: false,
      });
    } else if (directCdromFile) {
      if (activeOs) {
        const customGame: WindowsGameConfig = {
          id: `cdrom_${Date.now()}`,
          title: directTitle || directCdromFile.name.replace(/\.iso$/i, ""),
          genre: "직접 마운트 CD-ROM",
          executables: [],
          customCdromFile: directCdromFile,
          cdromFile: directCdromFile.name,
          cdromSize: directCdromFile.size,
          hasFolderFiles: false,
          folderFilesSize: 0,
          bootMode: "os-plus-hdb",
          sourceType: "custom-image",
          localPath: directCdromFile.name,
          totalSize: directCdromFile.size,
          hasSnapshot: false,
        };
        onLaunch({
          game: customGame,
          osImage: activeOs,
          ramMb,
          vgaRamMb,
          restoreSnapshot: false,
        });
      } else {
        onLaunch({
          game: null,
          osImage: {
            id: `direct_iso_${directCdromFile.name}`,
            name: directTitle || directCdromFile.name,
            fileName: directCdromFile.name,
            size: directCdromFile.size,
            kind: "cdrom",
            recommendedRamMb: ramMb,
            file: directCdromFile,
            localPath: directCdromFile.name,
            hasSnapshot: false,
            sourceType: "custom-file",
          },
          ramMb,
          vgaRamMb,
          restoreSnapshot: false,
        });
      }
    }
  }, [directDiskFile, directCdromFile, directTitle, activeOs, ramMb, vgaRamMb, onLaunch]);

  const filteredGames = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return games.filter((g) => {
      const matchesQuery =
        !q ||
        g.title.toLowerCase().includes(q) ||
        g.id.toLowerCase().includes(q) ||
        (g.originalTitle && g.originalTitle.toLowerCase().includes(q)) ||
        (g.description && g.description.toLowerCase().includes(q));
      if (!matchesQuery) return false;

      if (selectedFilter === "folder") return g.bootMode === "os-plus-hdb" && g.hasFolderFiles;
      if (selectedFilter === "cdrom") return Boolean(g.cdromFile);
      if (selectedFilter === "standalone") return g.bootMode === "standalone-hda";
      return true;
    });
  }, [games, searchQuery, selectedFilter]);

  return (
    <div class="launcher-container">
      {/* Top Header */}
      <header class="launcher-header">
        <div class="flex items-center gap-3.5">
          <div class="launcher-logo-icon">
            <span>WIN</span>
          </div>
          <div>
            <div class="flex items-center gap-2 flex-wrap">
              <h1 class="text-xl font-black tracking-wider text-sky-400 font-mono">
                WEB WINDOWS
              </h1>
              <span class="px-1.5 py-0.5 text-[10px] font-mono uppercase rounded bg-sky-500/20 text-sky-300 border border-sky-500/30">
                v86 x86 Player
              </span>
              <button
                type="button"
                onClick={handlePickLocalFolder}
                class="px-2 py-0.5 text-[11px] font-mono rounded bg-gray-900 hover:bg-gray-800 text-emerald-300 border border-emerald-500/40 cursor-pointer transition-colors"
                title="내 컴퓨터의 로컬 Windows 게임 폴더(예: ~/games/windows)를 직접 선택합니다"
              >
                📂 {displayDir} ({games.length}) ▾
              </button>
              {isUsingBrowserDir && (
                <button
                  type="button"
                  onClick={handleResetFolder}
                  class="px-2 py-0.5 text-[10px] font-mono rounded bg-gray-800 hover:bg-gray-700 text-gray-300 border border-gray-700"
                >
                  {isStaticHost ? "연결 해제" : "기본 경로로 복귀"}
                </button>
              )}
            </div>
            <p class="text-xs text-gray-400 mt-0.5">
              로컬 <code class="text-sky-300/90 font-mono">{displayDir}</code> 폴더의 Windows 95/98 게임을 D: 가상 드라이브로 마운트해 브라우저에서 실행하고 세이브를 동기화합니다
            </p>
          </div>
        </div>

        <div class="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-sky-500/50 bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 text-xs font-semibold transition-all shadow-sm"
            onClick={handlePickLocalFolder}
          >
            <span>📂</span>
            <span>로컬 게임 폴더 선택</span>
          </button>

          <button
            type="button"
            class="launcher-btn-secondary"
            onClick={loadCatalog}
            disabled={isLoading}
          >
            <span class={isLoading ? "inline-block animate-spin" : ""}>↻</span>
            <span>새로고침</span>
          </button>

          <button
            type="button"
            class="launcher-btn-secondary"
            onClick={() => setShowGuideModal(true)}
          >
            <span>❓</span>
            <span>설치 & 추가 가이드</span>
          </button>

          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/40 hover:bg-emerald-900/60 text-emerald-300 text-xs font-medium transition-all"
            onClick={() => setShowDirectModal(true)}
          >
            <span>💿</span>
            <span>.img / .iso 직접 부팅</span>
          </button>
        </div>
      </header>

      <main class="launcher-main">
        {/* Saved Browser Folder Reconnect Prompt */}
        {savedHandlePrompt && !isUsingBrowserDir && (
          <div class="mb-5 p-3.5 rounded-xl border border-sky-500/40 bg-sky-950/25 text-xs text-sky-200 flex items-center justify-between gap-3 flex-wrap">
            <div class="flex items-center gap-2">
              <span class="text-base">📂</span>
              <span>
                이전에 연결했던 로컬 폴더(
                <code class="font-mono text-sky-300 font-bold">{savedHandlePrompt.name}</code>
                )가 있습니다. 다시 연결하면 OS 이미지·게임·세이브가 직접 연동됩니다.
              </span>
            </div>
            <div class="flex items-center gap-2">
              <button
                type="button"
                onClick={handleReconnectSavedFolder}
                class="px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-gray-950 font-bold transition-colors"
              >
                로컬 폴더 다시 연결
              </button>
              <button
                type="button"
                onClick={handleResetFolder}
                class="px-2.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300"
              >
                닫기
              </button>
            </div>
          </div>
        )}

        {/* v86 VM Environment Control Panel */}
        <section class="mb-6 p-4 rounded-xl border border-gray-800 bg-gray-900/70 shadow-lg space-y-3.5">
          <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-gray-800/80">
            <div class="flex items-center gap-2 text-xs font-bold text-sky-300">
              <span>🖥️</span>
              <span>v86 x86 가상머신 (Windows 95 / 98)</span>
            </div>

            {activeOs ? (
              <span class="px-2.5 py-1 rounded text-[11px] font-mono bg-emerald-950/70 text-emerald-300 border border-emerald-700/50">
                ● OS 준비됨 · {activeOs.fileName} ({formatBytes(activeOs.size)})
              </span>
            ) : (
              <span class="px-2.5 py-1 rounded text-[11px] font-mono bg-amber-950/70 text-amber-300 border border-amber-700/50">
                OS 이미지 미감지 — _os 폴더에 .img 추가 또는 파일 선택
              </span>
            )}
          </div>

          <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div class="flex flex-wrap items-center gap-2.5 flex-1">
              {allOsImages.length > 0 ? (
                <select
                  value={activeOs?.id || ""}
                  onChange={(e) => {
                    const nextId = (e.target as HTMLSelectElement).value;
                    setSelectedOsId(nextId);
                    const found = allOsImages.find((o) => o.id === nextId);
                    if (found) setRamMb(found.recommendedRamMb);
                  }}
                  class="px-3 py-1.5 rounded-lg bg-gray-950 border border-gray-700 text-xs text-gray-100 font-medium focus:outline-none focus:border-sky-400"
                >
                  {allOsImages.map((os) => (
                    <option key={os.id} value={os.id}>
                      {os.name} ({formatBytes(os.size)}){os.hasSnapshot ? " ⚡스냅샷" : ""}
                    </option>
                  ))}
                </select>
              ) : (
                <div class="text-xs text-gray-400">
                  <code class="text-sky-300 font-mono">~/games/windows/_os/</code> 폴더에{" "}
                  <code class="text-gray-200 font-mono">win98.img</code> 또는{" "}
                  <code class="text-gray-200 font-mono">win95.img</code>를 넣어주세요.
                </div>
              )}

              <button
                type="button"
                onClick={handlePickCustomOsImage}
                class="px-2.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 text-xs font-medium border border-gray-700 transition-colors"
              >
                + OS 이미지 파일 선택...
              </button>

              {/* RAM selector */}
              <div class="flex items-center gap-1 bg-gray-950 border border-gray-800 rounded-lg p-0.5 text-[11px] font-mono">
                <span class="px-1.5 text-gray-500">RAM</span>
                {[32, 64, 128, 256].map((mb) => (
                  <button
                    key={mb}
                    type="button"
                    onClick={() => setRamMb(mb)}
                    class={`px-2 py-1 rounded transition-colors ${
                      ramMb === mb
                        ? "bg-sky-500 text-gray-950 font-bold"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    {mb}M
                  </button>
                ))}
              </div>

              {/* VGA RAM selector */}
              <div class="flex items-center gap-1 bg-gray-950 border border-gray-800 rounded-lg p-0.5 text-[11px] font-mono">
                <span class="px-1.5 text-gray-500">VRAM</span>
                {[8, 16].map((mb) => (
                  <button
                    key={mb}
                    type="button"
                    onClick={() => setVgaRamMb(mb)}
                    class={`px-2 py-1 rounded transition-colors ${
                      vgaRamMb === mb
                        ? "bg-sky-500/30 text-sky-300 font-bold"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    {mb}M
                  </button>
                ))}
              </div>
            </div>

            <div class="flex items-center gap-2 shrink-0 flex-wrap">
              {activeOs?.hasSnapshot && (
                <button
                  type="button"
                  onClick={() => handleLaunchOsDesktop(true)}
                  class="px-3.5 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-gray-950 text-xs font-bold transition-colors shadow-md shadow-emerald-950/50"
                  title="저장된 OS 부팅 완료 스냅샷으로 1초 만에 Windows 데스크톱을 엽니다"
                >
                  ⚡ 데스크톱 스냅샷 복원
                </button>
              )}
              <button
                type="button"
                onClick={() => handleLaunchOsDesktop(false)}
                disabled={!activeOs}
                class="px-3.5 py-2 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/50 text-sky-300 text-xs font-semibold transition-colors disabled:opacity-40 disabled:pointer-events-none"
              >
                🖥️ Windows 데스크톱 부팅
              </button>
            </div>
          </div>
        </section>

        {/* Controls Bar: Filter & Search */}
        <div class="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 mb-6">
          <div class="flex items-center gap-1.5 p-1 bg-gray-900 border border-gray-800 rounded-lg flex-wrap">
            {(
              [
                ["all", `전체 (${games.length})`],
                ["folder", "D: 폴더 게임"],
                ["cdrom", "CD-ROM (.iso)"],
                ["standalone", "단독 VM 이미지"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                class={`px-3 py-1 text-xs rounded font-medium transition-all ${
                  selectedFilter === key
                    ? "bg-sky-500 text-gray-950 font-bold shadow-sm"
                    : "text-gray-400 hover:text-gray-200"
                }`}
                onClick={() => setSelectedFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div class="relative w-full sm:w-64">
            <input
              type="text"
              value={searchQuery}
              onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              placeholder="Windows 게임 검색..."
              class="w-full px-3 py-1.5 pl-8 bg-gray-900 border border-gray-800 rounded-lg text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-sky-500/60"
            />
            <span class="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500 text-xs pointer-events-none">
              🔍
            </span>
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                class="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300 text-xs"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        {/* Error Banner */}
        {loadError && (
          <div class="mb-6 p-4 rounded-xl border border-red-800/60 bg-red-950/30 text-xs text-red-300 flex items-center justify-between gap-4">
            <div>
              <div class="font-bold mb-0.5">안내 / 오류</div>
              <div class="text-red-300/90 leading-relaxed">{loadError}</div>
            </div>
            <button
              type="button"
              onClick={() => setLoadError(null)}
              class="px-3 py-1.5 bg-red-900/60 hover:bg-red-800 rounded text-white font-medium shrink-0"
            >
              닫기
            </button>
          </div>
        )}

        {/* Loading or Game Grid */}
        {isLoading && games.length === 0 ? (
          <div class="text-center py-20 border border-dashed border-gray-800 rounded-xl text-gray-400 text-sm font-mono">
            {displayDir} 디렉터리를 스캔하는 중...
          </div>
        ) : (
          <>
            <div class="game-grid">
              {filteredGames.map((game) => {
                const activeEntry = entryOverrides[game.id] || game.entry;
                return (
                  <div key={game.id} class="game-card group">
                    {/* Media */}
                    <div class="game-card__media">
                      {game.coverImage ? (
                        <img src={game.coverImage} alt={game.title} class="game-card__img" />
                      ) : (
                        <div class="game-card__placeholder">
                          <span class="font-mono text-4xl text-gray-700 font-bold">
                            {game.title.slice(0, 2).toUpperCase()}
                          </span>
                        </div>
                      )}

                      {/* Top Badges */}
                      <div class="absolute top-2.5 left-2.5 z-10 flex items-center gap-1.5 flex-wrap">
                        {game.badge && (
                          <span class="px-2 py-0.5 text-[10px] font-semibold rounded bg-sky-500/90 text-gray-950 shadow-md">
                            {game.badge}
                          </span>
                        )}
                        {game.hasSnapshot && (
                          <span class="px-2 py-0.5 text-[10px] font-bold rounded bg-emerald-500/95 text-gray-950 shadow-md">
                            ⚡ 스냅샷
                          </span>
                        )}
                      </div>

                      <div class="absolute top-2.5 right-2.5 z-10">
                        <span class="px-2 py-0.5 text-[10px] font-mono rounded bg-gray-900/80 text-gray-300 border border-gray-700/50 backdrop-blur-sm">
                          {formatBytes(game.totalSize)}
                        </span>
                      </div>

                      {/* Hover Play Actions */}
                      <div class="game-card__overlay">
                        {game.hasSnapshot ? (
                          <>
                            <button
                              type="button"
                              class="game-card__play-btn"
                              onClick={() => handleLaunchGame(game, true)}
                              title="저장된 초기 스냅샷으로 1초 만에 바로 시작합니다"
                            >
                              <span>⚡</span>
                              <span>게임 시작</span>
                            </button>
                            <button
                              type="button"
                              class="flex items-center gap-1 px-3 py-2 rounded-full bg-gray-900/90 hover:bg-gray-800 text-gray-300 border border-gray-700 font-medium text-[11px] shadow-md"
                              onClick={() => handleLaunchGame(game, false)}
                              title="스냅샷 없이 Windows를 처음부터 부팅합니다"
                            >
                              <span>🔄</span>
                              <span>처음부터</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            class="game-card__play-btn"
                            onClick={() => handleLaunchGame(game, false)}
                          >
                            <span>▶</span>
                            <span>게임 시작</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Body */}
                    <div class="game-card__body">
                      <div class="flex items-start justify-between gap-2 mb-1">
                        <div>
                          <h2 class="game-card__title">{game.title}</h2>
                          {game.originalTitle && (
                            <p class="game-card__subtitle">{game.originalTitle}</p>
                          )}
                        </div>
                        {game.releaseYear && (
                          <span class="game-card__year">{game.releaseYear}</span>
                        )}
                      </div>

                      <div class="flex flex-wrap items-center gap-1.5 my-2">
                        {game.developer && (
                          <span class="game-tag bg-blue-950/60 text-blue-300 border border-blue-800/40">
                            {game.developer}
                          </span>
                        )}
                        {game.genre && (
                          <span class="game-tag bg-sky-950/60 text-sky-300 border border-sky-800/40">
                            {game.genre}
                          </span>
                        )}
                        {game.exeFormat === "win16" && (
                          <span class="game-tag bg-emerald-950/70 text-emerald-300 border border-emerald-700/40 font-mono">
                            Win16 · 256색
                          </span>
                        )}
                        {game.cdromFile && (
                          <span class="game-tag bg-purple-950/60 text-purple-300 border border-purple-800/40 font-mono">
                            💿 {game.cdromFile}
                          </span>
                        )}
                        {game.executables.length > 1 ? (
                          <select
                            value={activeEntry || ""}
                            onChange={(e) =>
                              setEntryOverrides((prev) => ({
                                ...prev,
                                [game.id]: (e.target as HTMLSelectElement).value,
                              }))
                            }
                            class="game-tag bg-gray-800 hover:bg-gray-700 text-gray-200 font-mono border border-gray-700 cursor-pointer"
                          >
                            {game.executables.map((exe) => (
                              <option key={exe} value={exe}>
                                {exe}
                              </option>
                            ))}
                          </select>
                        ) : activeEntry ? (
                          <span class="game-tag bg-gray-800 text-gray-300 font-mono">
                            {activeEntry}
                          </span>
                        ) : null}
                      </div>

                      {game.description && <p class="game-card__desc">{game.description}</p>}

                      <div class="mt-4 pt-3 border-t border-gray-800/80 flex items-center justify-between gap-2">
                        <div
                          class="text-[11px] text-gray-500 font-mono flex items-center gap-1.5 truncate"
                          title={game.localPath}
                        >
                          <span class="w-1.5 h-1.5 rounded-full bg-sky-500 shrink-0" />
                          <span class="truncate">{game.localPath}</span>
                        </div>

                        <div class="flex items-center gap-2 shrink-0">
                          {game.hasSnapshot ? (
                            <>
                              <button
                                type="button"
                                class="text-[11px] font-medium text-gray-400 hover:text-gray-200"
                                onClick={() => handleLaunchGame(game, false)}
                                title="스냅샷 없이 Windows를 처음부터 부팅합니다"
                              >
                                처음부터
                              </button>
                              <button
                                type="button"
                                class="game-card__quick-play"
                                onClick={() => handleLaunchGame(game, true)}
                                title="저장된 초기 스냅샷으로 1초 만에 바로 시작합니다"
                              >
                                ⚡ 플레이 ▶
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              class="game-card__quick-play"
                              onClick={() => handleLaunchGame(game, false)}
                            >
                              플레이 ▶
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {filteredGames.length === 0 && (
              <div class="text-center py-16 px-6 border border-dashed border-gray-800 rounded-xl bg-gray-900/30">
                <div class="max-w-lg mx-auto space-y-4">
                  <div class="text-4xl">🪟</div>
                  <p class="text-gray-200 text-base font-bold">
                    {games.length === 0
                      ? "아직 등록된 Windows 게임이 없습니다"
                      : "검색 조건에 맞는 게임이 없습니다"}
                  </p>
                  <p class="text-gray-400 text-xs leading-relaxed">
                    <code class="text-sky-300 font-mono">~/games/windows/_os/</code> 폴더에 Windows 95/98
                    디스크 이미지(<code class="text-gray-200 font-mono">win98.img</code>)를 넣고,{" "}
                    <code class="text-sky-300 font-mono">~/games/windows/게임폴더/</code>에 게임 파일이나{" "}
                    <code class="text-gray-200 font-mono">.iso</code>를 넣으면 자동으로 카드가 표시됩니다.
                  </p>
                  <div class="flex items-center justify-center gap-2.5 flex-wrap pt-2">
                    <button
                      type="button"
                      onClick={handlePickLocalFolder}
                      class="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-gray-950 text-xs font-bold transition-colors"
                    >
                      📂 로컬 폴더 선택하기
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowDirectModal(true)}
                      class="px-4 py-2 rounded-lg bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-500/40 text-xs font-semibold transition-colors"
                    >
                      💿 .img / .iso 파일 직접 부팅
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowGuideModal(true)}
                      class="px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 text-xs font-medium transition-colors"
                    >
                      ❓ 폴더 구성 가이드 보기
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </main>

      {/* Direct Boot Modal (.img / .iso) */}
      {showDirectModal && (
        <div
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          onClick={() => setShowDirectModal(false)}
        >
          <div
            class="w-full max-w-md rounded-2xl border border-gray-800 bg-gray-900 p-6 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="flex items-center justify-between">
              <h3 class="text-base font-bold text-sky-400">💿 디스크 / ISO 파일 직접 부팅</h3>
              <button
                type="button"
                onClick={() => setShowDirectModal(false)}
                class="text-gray-500 hover:text-gray-200 text-sm"
              >
                ✕
              </button>
            </div>

            <p class="text-xs text-gray-400 leading-relaxed">
              부팅 가능한 Windows 95/98 하드디스크 이미지(<code class="text-sky-300">.img/.vhd</code>)나
              게임 CD-ROM(<code class="text-sky-300">.iso</code>)을 바로 선택해 실행할 수 있습니다.
              대용량 파일도 메모리에 전부 올리지 않고 필요한 섹터만 비동기 로딩합니다.
            </p>

            <div class="space-y-3 text-xs">
              <div>
                <label class="block text-gray-300 font-semibold mb-1">
                  부팅 하드디스크 / 플로피 이미지 (.img, .vhd, .flp)
                </label>
                <button
                  type="button"
                  onClick={async () => {
                    const files = await fileDialog({ accept: ".img,.vhd,.flp,.ima,.bin" });
                    if (files?.[0]) {
                      setDirectDiskFile(files[0]);
                      if (!directTitle) setDirectTitle(files[0].name.replace(/\.[^.]+$/, ""));
                    }
                  }}
                  class="w-full px-3 py-2 rounded-lg bg-gray-950 hover:bg-gray-800 border border-gray-700 text-left font-mono text-gray-200 truncate"
                >
                  {directDiskFile
                    ? `💾 ${directDiskFile.name} (${formatBytes(directDiskFile.size)})`
                    : "클릭하여 .img / .vhd 파일 선택..."}
                </button>
              </div>

              <div>
                <label class="block text-gray-300 font-semibold mb-1">
                  CD-ROM 이미지 (선택 사항, .iso)
                </label>
                <button
                  type="button"
                  onClick={async () => {
                    const files = await fileDialog({ accept: ".iso" });
                    if (files?.[0]) {
                      setDirectCdromFile(files[0]);
                      if (!directTitle) setDirectTitle(files[0].name.replace(/\.iso$/i, ""));
                    }
                  }}
                  class="w-full px-3 py-2 rounded-lg bg-gray-950 hover:bg-gray-800 border border-gray-700 text-left font-mono text-gray-200 truncate"
                >
                  {directCdromFile
                    ? `💿 ${directCdromFile.name} (${formatBytes(directCdromFile.size)})`
                    : "클릭하여 .iso CD-ROM 선택 (선택 사항)..."}
                </button>
              </div>

              <div>
                <label class="block text-gray-300 font-semibold mb-1">세션 표시 이름</label>
                <input
                  type="text"
                  value={directTitle}
                  onInput={(e) => setDirectTitle((e.target as HTMLInputElement).value)}
                  placeholder="예: Windows 98 SE + 삼국지 조조전"
                  class="w-full px-3 py-2 rounded-lg bg-gray-950 border border-gray-700 text-gray-100 focus:outline-none focus:border-sky-400"
                />
              </div>
            </div>

            <div class="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowDirectModal(false)}
                class="px-4 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs font-medium"
              >
                취소
              </button>
              <button
                type="button"
                disabled={!directDiskFile && !directCdromFile}
                onClick={() => {
                  setShowDirectModal(false);
                  handleDirectBootSubmit();
                }}
                class="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-gray-950 text-xs font-bold disabled:opacity-40"
              >
                🚀 가상 머신 부팅
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Setup & Add Games Guide Modal */}
      {showGuideModal && (
        <div
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          onClick={() => setShowGuideModal(false)}
        >
          <div
            class="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-2xl border border-gray-800 bg-gray-900 p-6 shadow-2xl space-y-4 text-xs text-gray-300"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="flex items-center justify-between border-b border-gray-800 pb-3">
              <h3 class="text-base font-bold text-sky-400">
                📖 Web Windows 폴더 구성 및 플레이 가이드
              </h3>
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                class="text-gray-500 hover:text-gray-200 text-sm"
              >
                ✕
              </button>
            </div>

            <div class="space-y-2">
              <h4 class="font-bold text-gray-100 text-sm">1. 권장 로컬 폴더 구조 (~/games/windows)</h4>
              <pre class="p-3 rounded-lg bg-gray-950 border border-gray-800 font-mono text-[11px] text-sky-200 overflow-x-auto">{`~/games/windows/
├── _os/
│   ├── win98.img          # Windows 98 SE 하드디스크 이미지 (C:)
│   └── win95.img          # Windows 95 OSR2 이미지 (선택)
├── jojo/                  # 게임 폴더 -> 실행 시 D: 드라이브로 자동 마운트!
│   ├── EKDC.EXE
│   ├── cover.png          # (선택) 런처 썸네일
│   └── game.json          # (선택) 제목·설명·RAM 메타데이터
└── starcraft/
    ├── StarCraft.iso      # .iso가 있으면 E: CD-ROM으로 동시 마운트!
    └── ...`}</pre>
            </div>

            <div class="space-y-1.5">
              <h4 class="font-bold text-gray-100 text-sm">2. 게임 실행 및 D: 드라이브 세이브 동기화</h4>
              <ul class="list-disc pl-5 space-y-1 text-gray-400">
                <li>
                  게임 카드를 실행하면 선택한 Windows OS가 <code class="text-sky-300">C:</code>로 부팅되고,
                  게임 폴더 전체가 쓰기 가능한 FAT16 가상 하드디스크 <code class="text-emerald-300">D:</code>로 자동 마운트됩니다.
                </li>
                <li>
                  Windows 부팅 후 <strong>내 컴퓨터 → D: 드라이브</strong>에서 게임을 실행하고 저장하세요.
                </li>
                <li>
                  플레이 중 또는 종료 전에 좌측 툴바의 <strong class="text-emerald-300">↑ 세이브 동기화</strong> 버튼을 누르면{" "}
                  <code class="text-emerald-300">D:</code>에서 변경·생성된 세이브 파일만 추출해 로컬 게임 폴더에 직접 저장합니다 (원본은 <code class="text-gray-200">.backup/</code>에 안전 보관).
                </li>
              </ul>
            </div>

            <div class="space-y-1.5">
              <h4 class="font-bold text-gray-100 text-sm">3. ⚡ 1초 부팅 팁 (VM 스냅샷)</h4>
              <p class="text-gray-400 leading-relaxed">
                Windows 98을 처음 한 번 부팅해 바탕화면(또는 게임 타이틀)까지 띄운 뒤 좌측{" "}
                <strong class="text-sky-300">⚡ 스냅샷 저장</strong>을 눌러 두세요. 다음부터는 카드의{" "}
                <strong class="text-emerald-300">⚡ 이어하기</strong> 버튼으로 부팅 대기 없이 1초 만에 바로 재개됩니다.
              </p>
            </div>

            <div class="space-y-1.5">
              <h4 class="font-bold text-gray-100 text-sm">4. 선택 사항: game.json 예시</h4>
              <pre class="p-3 rounded-lg bg-gray-950 border border-gray-800 font-mono text-[11px] text-gray-300 overflow-x-auto">{`{
  "title": "삼국지 조조전",
  "originalTitle": "Sangokushi Sousouden",
  "releaseYear": 1998,
  "developer": "KOEI",
  "genre": "SRPG",
  "entry": "EKDC.EXE",
  "osImage": "win98.img",
  "ramMb": 128
}`}</pre>
            </div>

            <div class="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                class="px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-gray-950 font-bold"
              >
                확인
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
