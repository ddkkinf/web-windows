export interface DriveCachedFile {
  key: string; // `${scopeId}::${relPath}`
  scopeId: string;
  relPath: string;
  fileId: string;
  md5Checksum?: string;
  modifiedTime?: string;
  size: number;
  bytes: Uint8Array;
  cachedAt: number;
}

export interface DriveCachedChunk {
  key: string; // `${fileId}::${versionTag}::${offset}`
  fileId: string;
  versionTag: string;
  offset: number;
  bytes: Uint8Array;
  cachedAt: number;
}

const CACHE_DB_NAME = "web-windows-gdrive-cache";
const FILES_STORE = "files";
const CHUNKS_STORE = "chunks";
const SCOPE_ID_INDEX = "by_scopeId";

let dbPromise: Promise<IDBDatabase> | null = null;

function openCacheDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = window.indexedDB.open(CACHE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(FILES_STORE)) {
        const store = db.createObjectStore(FILES_STORE, { keyPath: "key" });
        store.createIndex(SCOPE_ID_INDEX, "scopeId", { unique: false });
      }
      if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
        db.createObjectStore(CHUNKS_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export function makeDriveCacheKey(scopeId: string, relPath: string): string {
  return `${scopeId}::${relPath}`;
}

export async function getCachedDriveScopeFiles(
  scopeId: string,
): Promise<Map<string, DriveCachedFile>> {
  const result = new Map<string, DriveCachedFile>();
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES_STORE, "readonly");
      const index = tx.objectStore(FILES_STORE).index(SCOPE_ID_INDEX);
      const req = index.getAll(IDBKeyRange.only(scopeId));
      req.onsuccess = () => {
        const items = (req.result || []) as DriveCachedFile[];
        for (const item of items) {
          result.set(item.relPath, item);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Never block playback on cache read failure
  }
  return result;
}

export async function getCachedDriveFile(
  scopeId: string,
  relPath: string,
): Promise<DriveCachedFile | null> {
  try {
    const db = await openCacheDb();
    return await new Promise<DriveCachedFile | null>((resolve) => {
      const tx = db.transaction(FILES_STORE, "readonly");
      const req = tx.objectStore(FILES_STORE).get(makeDriveCacheKey(scopeId, relPath));
      req.onsuccess = () => resolve((req.result as DriveCachedFile) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function putCachedDriveFile(
  entry: Omit<DriveCachedFile, "key" | "cachedAt">,
): Promise<void> {
  try {
    const db = await openCacheDb();
    const record: DriveCachedFile = {
      ...entry,
      key: makeDriveCacheKey(entry.scopeId, entry.relPath),
      cachedAt: Date.now(),
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES_STORE, "readwrite");
      tx.objectStore(FILES_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IDB quota errors
  }
}

export async function deleteCachedDriveFile(scopeId: string, relPath: string): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(FILES_STORE, "readwrite");
      tx.objectStore(FILES_STORE).delete(makeDriveCacheKey(scopeId, relPath));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore IDB delete errors
  }
}

export async function getCachedDriveChunk(
  fileId: string,
  versionTag: string,
  offset: number,
): Promise<Uint8Array | null> {
  try {
    const db = await openCacheDb();
    const key = `${fileId}::${versionTag}::${offset}`;
    return await new Promise<Uint8Array | null>((resolve) => {
      const tx = db.transaction(CHUNKS_STORE, "readonly");
      const req = tx.objectStore(CHUNKS_STORE).get(key);
      req.onsuccess = () => resolve((req.result as DriveCachedChunk | undefined)?.bytes ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function putCachedDriveChunk(
  fileId: string,
  versionTag: string,
  offset: number,
  bytes: Uint8Array,
): Promise<void> {
  try {
    const db = await openCacheDb();
    const record: DriveCachedChunk = {
      key: `${fileId}::${versionTag}::${offset}`,
      fileId,
      versionTag,
      offset,
      bytes,
      cachedAt: Date.now(),
    };
    await new Promise<void>((resolve) => {
      const tx = db.transaction(CHUNKS_STORE, "readwrite");
      tx.objectStore(CHUNKS_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore IDB quota errors
  }
}

export async function clearAllDriveCache(): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction([FILES_STORE, CHUNKS_STORE], "readwrite");
      tx.objectStore(FILES_STORE).clear();
      tx.objectStore(CHUNKS_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore
  }
}
