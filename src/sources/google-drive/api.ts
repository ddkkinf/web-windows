import { clearAccessToken, ensureValidAccessToken } from "./auth";

export const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const RESUMABLE_THRESHOLD_BYTES = 4 * 1024 * 1024; // 4 MB
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB (multiple of 256 KiB required by Google Drive)

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  parents?: string[];
}

export interface DriveTreeEntry {
  relPath: string;
  file: DriveFileMeta;
}

function escapeQueryValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function driveFetch(
  url: string,
  init: RequestInit = {},
  retryOnUnauthorized = true,
): Promise<Response> {
  const token = await ensureValidAccessToken();
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);

  const res = await fetch(url, { ...init, headers });
  if (res.status === 401 && retryOnUnauthorized) {
    clearAccessToken();
    return driveFetch(url, init, false);
  }
  return res;
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string } };
    if (data?.error?.message) {
      return `${fallback}: ${data.error.message}`;
    }
  } catch {
    // ignore
  }
  return `${fallback} (HTTP ${res.status})`;
}

export async function listAllAccessibleDriveFiles(): Promise<DriveFileMeta[]> {
  const files: DriveFileMeta[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q: "trashed = false",
      pageSize: "1000",
      fields: "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,parents)",
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`);
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, "Google Drive 파일 목록 조회 실패"));
    }

    const data = (await res.json()) as {
      files?: DriveFileMeta[];
      nextPageToken?: string;
    };
    if (data.files) {
      files.push(...data.files);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return files;
}

export async function listDriveChildren(folderId: string): Promise<DriveFileMeta[]> {
  const files: DriveFileMeta[] = [];
  let pageToken: string | undefined;

  do {
    const q = `'${escapeQueryValue(folderId)}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      pageSize: "1000",
      fields: "nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,parents)",
      orderBy: "folder,name",
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`);
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res, "Google Drive 폴더 목록 조회 실패"));
    }

    const data = (await res.json()) as {
      files?: DriveFileMeta[];
      nextPageToken?: string;
    };
    if (data.files) {
      files.push(...data.files);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return files;
}

export async function findDriveFolderByName(
  name: string,
  parentId = "root",
): Promise<DriveFileMeta | null> {
  const q = [
    `name = '${escapeQueryValue(name)}'`,
    `mimeType = '${DRIVE_FOLDER_MIME}'`,
    `'${escapeQueryValue(parentId)}' in parents`,
    "trashed = false",
  ].join(" and ");

  const params = new URLSearchParams({
    q,
    pageSize: "10",
    fields: "files(id,name,mimeType,modifiedTime,parents)",
  });

  const res = await driveFetch(`${DRIVE_API_BASE}/files?${params.toString()}`);
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, "Google Drive 폴더 검색 실패"));
  }
  const data = (await res.json()) as { files?: DriveFileMeta[] };
  return data.files?.[0] ?? null;
}

export async function createDriveFolder(
  name: string,
  parentId = "root",
): Promise<DriveFileMeta> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files?fields=id,name,mimeType,modifiedTime,parents`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        name,
        mimeType: DRIVE_FOLDER_MIME,
        parents: [parentId],
      }),
    },
  );
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Google Drive 폴더(${name}) 생성 실패`));
  }
  return (await res.json()) as DriveFileMeta;
}

export async function findOrCreateDriveFolder(
  name: string,
  parentId = "root",
): Promise<DriveFileMeta> {
  const existing = await findDriveFolderByName(name, parentId);
  if (existing) return existing;
  return createDriveFolder(name, parentId);
}

export async function ensureDriveFolderPath(
  rootFolderId: string,
  parts: string[],
  folderCache?: Map<string, string>,
): Promise<string> {
  let currentId = rootFolderId;
  let currentPath = "";

  for (const part of parts) {
    currentPath = currentPath ? `${currentPath}/${part}` : part;
    const cachedId = folderCache?.get(currentPath);
    if (cachedId) {
      currentId = cachedId;
      continue;
    }

    const folder = await findOrCreateDriveFolder(part, currentId);
    currentId = folder.id;
    folderCache?.set(currentPath, currentId);
  }

  return currentId;
}

export async function listDriveFolderTreeRecursive(
  folderId: string,
  options?: {
    includeHidden?: boolean;
    allowedHiddenDirs?: Set<string>;
    prefix?: string;
  },
): Promise<DriveTreeEntry[]> {
  const includeHidden = options?.includeHidden ?? false;
  const allowedHidden = options?.allowedHiddenDirs;
  const prefix = options?.prefix ?? "";
  const children = await listDriveChildren(folderId);
  const results: DriveTreeEntry[] = [];
  const subFolders: Array<{ id: string; relPath: string }> = [];

  for (const child of children) {
    const isFolder = child.mimeType === DRIVE_FOLDER_MIME;
    if (child.name.startsWith(".")) {
      if (!includeHidden && !(isFolder && allowedHidden?.has(child.name))) {
        continue;
      }
    }
    const relPath = prefix ? `${prefix}/${child.name}` : child.name;
    if (isFolder) {
      subFolders.push({ id: child.id, relPath });
    } else {
      results.push({ relPath, file: child });
    }
  }

  if (subFolders.length > 0) {
    const nestedLists = await Promise.all(
      subFolders.map((sub) =>
        listDriveFolderTreeRecursive(sub.id, {
          includeHidden,
          allowedHiddenDirs: allowedHidden,
          prefix: sub.relPath,
        }),
      ),
    );
    for (const nested of nestedLists) {
      results.push(...nested);
    }
  }

  return results;
}

export async function downloadDriveFileBytes(
  fileId: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
  );
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, "Google Drive 파일 다운로드 실패"));
  }

  if (res.body && onProgress) {
    const total = Number(res.headers.get("content-length") || 0);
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
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    return merged;
  }

  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Fetch an exact byte range from a large Google Drive file (e.g. win98.img or .iso)
 * so v86 can stream disk sectors asynchronously without downloading the full image.
 */
export async function downloadDriveFileRange(
  fileId: string,
  start: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const end = start + length - 1;
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
    {
      headers: {
        Range: `bytes=${start}-${end}`,
      },
      signal,
    },
  );
  if (!res.ok && res.status !== 206) {
    throw new Error(await parseErrorMessage(res, "Google Drive 디스크 섹터 읽기 실패"));
  }
  return new Uint8Array(await res.arrayBuffer());
}

async function uploadResumableDriveBlob(
  payload: Blob,
  mimeType: string,
  options: {
    parentId?: string;
    fileName?: string;
    existingFileId?: string;
    onProgress?: (loaded: number, total: number) => void;
  },
): Promise<DriveFileMeta> {
  const total = payload.size;
  const isUpdate = Boolean(options.existingFileId);
  const initUrl = isUpdate
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(options.existingFileId!)}?uploadType=resumable&fields=id,name,mimeType,size,md5Checksum,modifiedTime,parents`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,mimeType,size,md5Checksum,modifiedTime,parents`;

  const initRes = await driveFetch(initUrl, {
    method: isUpdate ? "PATCH" : "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mimeType,
      "X-Upload-Content-Length": String(total),
    },
    body: JSON.stringify(
      isUpdate
        ? {}
        : {
            name: options.fileName,
            parents: options.parentId ? [options.parentId] : undefined,
          },
    ),
  });

  if (!initRes.ok) {
    throw new Error(
      await parseErrorMessage(
        initRes,
        `Google Drive 대용량 업로드 세션 생성 실패 (${options.fileName || options.existingFileId})`,
      ),
    );
  }

  const uploadUrl = initRes.headers.get("Location");
  if (!uploadUrl) {
    throw new Error("Google Drive Resumable Upload URL을 받지 못했습니다.");
  }

  if (total === 0) {
    const emptyRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": mimeType,
        "Content-Length": "0",
      },
      body: new Uint8Array(0),
    });
    if (!emptyRes.ok) {
      throw new Error(await parseErrorMessage(emptyRes, "Google Drive 빈 파일 업로드 실패"));
    }
    return (await emptyRes.json()) as DriveFileMeta;
  }

  let offset = 0;
  let lastResult: DriveFileMeta | null = null;

  while (offset < total) {
    const endExclusive = Math.min(offset + RESUMABLE_CHUNK_BYTES, total);
    const chunkBlob = payload.slice(offset, endExclusive);
    const rangeHeader = `bytes ${offset}-${endExclusive - 1}/${total}`;

    const chunkRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": mimeType,
        "Content-Range": rangeHeader,
      },
      body: chunkBlob,
    });

    if (chunkRes.status === 308) {
      // Resume incomplete -> advance offset using Drive's Range header if provided
      const rangeResp = chunkRes.headers.get("Range");
      const m = rangeResp?.match(/bytes=0-(\d+)/);
      offset = m ? Number(m[1]) + 1 : endExclusive;
      options.onProgress?.(offset, total);
      continue;
    }

    if (chunkRes.ok) {
      lastResult = (await chunkRes.json()) as DriveFileMeta;
      offset = total;
      options.onProgress?.(total, total);
      break;
    }

    throw new Error(
      await parseErrorMessage(
        chunkRes,
        `Google Drive 청크 업로드 실패 (${options.fileName || options.existingFileId})`,
      ),
    );
  }

  if (!lastResult) {
    throw new Error("Google Drive 업로드 완료 응답을 받지 못했습니다.");
  }
  return lastResult;
}

export async function uploadNewDriveFile(
  parentId: string,
  fileName: string,
  data: Uint8Array | Blob,
  mimeType = "application/octet-stream",
  onProgress?: (loaded: number, total: number) => void,
): Promise<DriveFileMeta> {
  const size = data instanceof Blob ? data.size : data.byteLength;
  if (size > RESUMABLE_THRESHOLD_BYTES || data instanceof Blob) {
    const blob =
      data instanceof Blob ? data : new Blob([data as unknown as BlobPart], { type: mimeType });
    return uploadResumableDriveBlob(blob, mimeType, {
      parentId,
      fileName,
      onProgress,
    });
  }

  const boundary = `web_windows_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const metadata = JSON.stringify({ name: fileName, parents: [parentId] });

  const encoder = new TextEncoder();
  const preamble = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
  );
  const epilogue = encoder.encode(`\r\n--${boundary}--`);

  const body = new Uint8Array(preamble.byteLength + data.byteLength + epilogue.byteLength);
  body.set(preamble, 0);
  body.set(data, preamble.byteLength);
  body.set(epilogue, preamble.byteLength + data.byteLength);

  const res = await driveFetch(
    `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,size,md5Checksum,modifiedTime,parents`,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body: body as unknown as BodyInit,
    },
  );
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Google Drive 파일(${fileName}) 업로드 실패`));
  }
  onProgress?.(size, size);
  return (await res.json()) as DriveFileMeta;
}

export async function updateDriveFileBytes(
  fileId: string,
  data: Uint8Array | Blob,
  mimeType = "application/octet-stream",
  onProgress?: (loaded: number, total: number) => void,
): Promise<DriveFileMeta> {
  const size = data instanceof Blob ? data.size : data.byteLength;
  if (size > RESUMABLE_THRESHOLD_BYTES || data instanceof Blob) {
    const blob =
      data instanceof Blob ? data : new Blob([data as unknown as BlobPart], { type: mimeType });
    return uploadResumableDriveBlob(blob, mimeType, {
      existingFileId: fileId,
      onProgress,
    });
  }

  const res = await driveFetch(
    `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,mimeType,size,md5Checksum,modifiedTime,parents`,
    {
      method: "PATCH",
      headers: { "Content-Type": mimeType },
      body: data as unknown as BodyInit,
    },
  );
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, "Google Drive 파일 업데이트 실패"));
  }
  onProgress?.(size, size);
  return (await res.json()) as DriveFileMeta;
}

export async function copyDriveFile(
  fileId: string,
  parentId: string,
  name: string,
): Promise<DriveFileMeta> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}/copy?fields=id,name,mimeType,size,md5Checksum,modifiedTime,parents`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, parents: [parentId] }),
    },
  );
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Google Drive 백업(${name}) 생성 실패`));
  }
  return (await res.json()) as DriveFileMeta;
}

export async function deleteDriveFile(fileId: string): Promise<void> {
  const res = await driveFetch(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`,
    { method: "DELETE" },
  );
  if (!res.ok && res.status !== 404) {
    throw new Error(await parseErrorMessage(res, "Google Drive 항목 삭제 실패"));
  }
}
