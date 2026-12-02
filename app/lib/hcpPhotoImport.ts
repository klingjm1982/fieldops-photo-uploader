import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { drive_v3 } from "googleapis";
import {
  datePartsFromServiceDate,
  findOrCreateWeeklySubfolder,
  getDriveClient,
  localTimeParts,
  prepareUploadFile,
  weekFolderName,
} from "@/app/lib/photoUploadStorage";

const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = /^image\/(jpeg|png|webp|heic|heif|gif|tiff|avif|bmp)$/;
const IMAGE_EXTENSION = /\.(jpe?g|png|webp|heic|heif|gif|tiff?|avif|bmp)$/i;
const FOLDER_ID = /^[a-zA-Z0-9_-]{10,150}$/;
const FOLDER_TYPE = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,webViewLink,appProperties,trashed";
const IMPORT_KEY = "fieldopsHcpAttachment";
const pendingFolders = new Map<string, Promise<string>>();

export class PhotoImportError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function photoHostAllowed(url: URL) {
  return (process.env.HCP_PILOT_PHOTO_HOSTS ?? "").split(",")
    .some(host => host.trim().toLowerCase() === url.hostname);
}

async function fetchPhoto(url: URL, filename: string, mimeType: string) {
  if (!photoHostAllowed(url)) {
    throw new PhotoImportError("Configure HCP_PILOT_PHOTO_HOSTS for this attachment hostname.", 503);
  }
  const response = await fetch(url, {
    cache: "no-store",
    redirect: "error",
    headers: { "Accept-Encoding": "identity" },
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new PhotoImportError(`Housecall Pro did not return the full photo. HTTP ${response.status}.`, 502);
  }

  const headerType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  const extension = filename.match(IMAGE_EXTENSION)?.[1].toLowerCase();
  const fileType = extension === "jpg" ? "jpeg" : extension === "tif" ? "tiff" : extension;
  const contentType = headerType === "application/octet-stream"
    ? mimeType || (fileType ? "image/" + fileType : "")
    : headerType;
  const length = Number(response.headers.get("content-length"));
  if (!IMAGE_TYPES.test(contentType) || length > MAX_PHOTO_BYTES || response.headers.has("content-range")) {
    await response.body.cancel();
    throw new PhotoImportError("The response must contain a full supported image of 25 MB or less.", 422);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PHOTO_BYTES) {
        throw new PhotoImportError("The photo exceeds the 25 MB import limit.", 422);
      }
      chunks.push(value);
    }
    if (size === 0 || (length > 0 && size !== length)) {
      throw new PhotoImportError("Housecall Pro returned an incomplete photo.", 502);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new File(chunks.map(chunk => Buffer.from(chunk)), filename, { type: contentType });
}

type Reservation = { fileId: string; folderId: string; serviceDate: string };

function hasCode(error: unknown, code: string | number) {
  return typeof error === "object" && error !== null &&
    (("code" in error && (error.code === code || error.code === String(code))) ||
      ("status" in error && error.status === code));
}

async function getDestination(drive: drive_v3.Drive, folderId: string) {
  if (!FOLDER_ID.test(folderId)) throw new PhotoImportError("Paste the Drive folder ID.", 400);
  try {
    const { data: folder } = await drive.files.get({
      fileId: folderId,
      fields: "id,name,mimeType,trashed,driveId,webViewLink,capabilities(canAddChildren)",
      supportsAllDrives: true,
    });
    if (folder.mimeType !== FOLDER_TYPE || folder.trashed || folder.id !== folderId) {
      throw new PhotoImportError("Select an active Google Drive folder.", 400);
    }
    if (!folder.capabilities?.canAddChildren) {
      throw new PhotoImportError("The local Google service account needs permission to add files in this folder.", 403);
    }
    return {
      id: folderId,
      name: folder.name || folderId,
      driveId: folder.driveId || undefined,
      link: folder.webViewLink || "https://drive.google.com/drive/folders/" + folderId,
    };
  } catch (error) {
    if (hasCode(error, 404) || (hasCode(error, 403) && !(error instanceof PhotoImportError))) {
      throw new PhotoImportError("Drive could not open this folder. Confirm the ID and share it with the local Google service account.", 403);
    }
    throw error;
  }
}

export async function checkHcpDriveFolder(folderId: string, timeout?: number) {
  return await getDestination(await getDriveClient(timeout), folderId);
}

async function reserveFile(drive: drive_v3.Drive, key: string, folderId: string, serviceDate: string) {
  const directory = path.join(process.cwd(), ".fieldops-hcp-imports");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, `${key}.json`);
  try {
    return JSON.parse(await readFile(filename, "utf8")) as Reservation;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }

  const generated = await drive.files.generateIds({ count: 1, space: "drive" });
  const fileId = generated.data.ids?.[0];
  if (!fileId) throw new Error("Google Drive did not reserve a file ID.");
  const reservation = { fileId, folderId, serviceDate };
  const temporary = path.join(directory, `${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify(reservation), { mode: 0o600, flag: "wx" });
  try {
    // Linking a complete reservation publishes it atomically. Concurrent requests share the winning ID.
    await link(temporary, filename);
    return reservation;
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    return JSON.parse(await readFile(filename, "utf8")) as Reservation;
  } finally {
    await unlink(temporary);
  }
}

async function readImportedFile(drive: drive_v3.Drive, fileId: string, key: string) {
  let file: drive_v3.Schema$File;
  try {
    const response = await drive.files.get({ fileId, fields: FILE_FIELDS, supportsAllDrives: true });
    file = response.data;
  } catch (error) {
    if (hasCode(error, 404)) return null;
    throw error;
  }
  if (file.trashed || file.appProperties?.[IMPORT_KEY] !== key) {
    throw new PhotoImportError("The reserved Drive file has changed. Review it in Drive before retrying.", 409);
  }
  return file;
}

async function weeklyFolder(drive: drive_v3.Drive, folderId: string, week: string, sharedDriveId?: string) {
  const key = `${folderId}/${week}`;
  const existing = pendingFolders.get(key);
  if (existing) return await existing;
  const pending = findOrCreateWeeklySubfolder(drive, folderId, week, sharedDriveId);
  pendingFolders.set(key, pending);
  try {
    return await pending;
  } finally {
    pendingFolders.delete(key);
  }
}

async function findPreviouslyImportedFile(drive: drive_v3.Drive, weekFolderId: string, key: string, sharedDriveId?: string) {
  const { data } = await drive.files.list({
    q: `'${weekFolderId}' in parents and trashed=false and appProperties has { key='${IMPORT_KEY}' and value='${key}' }`,
    fields: "files(id),nextPageToken",
    pageSize: 2,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    ...(sharedDriveId ? { corpora: "drive", driveId: sharedDriveId } : {}),
  });
  if (data.nextPageToken || (data.files?.length ?? 0) > 1) {
    throw new PhotoImportError("Multiple Drive files match this photo. Review the destination.", 409);
  }
  return data.files?.[0]?.id;
}

type ReservePhoto = (key: string, folderId: string, date: string, chooseId: () => Promise<string>) => Promise<Reservation>;

export async function importHcpPhoto(params: {
  key: string;
  url: URL;
  filename: string;
  mimeType: string;
  folderId: string;
  serviceDate: string;
  saveReservation?: ReservePhoto;
}) {
  const { key, url, filename, mimeType, folderId, serviceDate } = params;
  const dateParts = datePartsFromServiceDate(serviceDate);
  if (!dateParts) throw new PhotoImportError("Enter a valid service date.", 400);
  const week = weekFolderName(dateParts);
  const drive = await getDriveClient(params.saveReservation ? 10_000 : undefined);
  const destination = await getDestination(drive, folderId);
  let weekFolderId: string | undefined;
  const reservation = params.saveReservation
    ? await params.saveReservation(key, folderId, serviceDate, async () => {
      weekFolderId = await weeklyFolder(drive, folderId, week, destination.driveId);
      const priorId = await findPreviouslyImportedFile(drive, weekFolderId, key, destination.driveId);
      if (priorId) return priorId;
      const { data } = await drive.files.generateIds({ count: 1, space: "drive" });
      const fileId = data.ids?.[0];
      if (!fileId) throw new Error("Google Drive did not reserve a file ID.");
      return fileId;
    })
    : await reserveFile(drive, key, folderId, serviceDate);
  if (reservation.folderId !== folderId || reservation.serviceDate !== serviceDate) {
    throw new PhotoImportError("This photo is already assigned to a different site or service date. Check the original import.", 409);
  }

  const { fileId } = reservation;
  const outcome = (file: drive_v3.Schema$File, alreadyImported: boolean) => ({
    fileId,
    fileLink: file.webViewLink || `https://drive.google.com/open?id=${encodeURIComponent(fileId)}`,
    weekFolderName: week,
    alreadyImported,
  });
  const existing = await readImportedFile(drive, fileId, key);
  if (existing) return outcome(existing, true);

  const prepared = await prepareUploadFile(await fetchPhoto(url, filename, mimeType));
  weekFolderId ??= await weeklyFolder(drive, folderId, week, destination.driveId);
  const now = localTimeParts(new Date(), process.env.SERVICE_TIME_ZONE || "America/Chicago");
  const safeName = prepared.finalOriginalName.replace(/[^\w.\-]+/g, "_");
  try {
    const created = await drive.files.create({
      requestBody: {
        id: fileId,
        name: `${serviceDate}_uploaded-${now.fileStamp}_${safeName}`,
        parents: [weekFolderId],
        appProperties: { [IMPORT_KEY]: key },
      },
      media: { mimeType: prepared.mimeType, body: Readable.from(prepared.buffer) },
      fields: FILE_FIELDS,
      supportsAllDrives: true,
    });
    return outcome(created.data, false);
  } catch (error) {
    if (!hasCode(error, 409)) throw error;
    const saved = await readImportedFile(drive, fileId, key);
    if (saved) return outcome(saved, true);
    throw new PhotoImportError("Drive is still settling the previous import. Retry to check the same file ID.", 409);
  }
}

export async function importedHcpPhotoBatch(params: {
  keys: string[];
  folderId: string;
  serviceDate: string;
}) {
  const dateParts = datePartsFromServiceDate(params.serviceDate);
  if (!dateParts) throw new PhotoImportError("Enter a valid service date.", 400);
  const week = weekFolderName(dateParts);
  const drive = await getDriveClient(10_000);
  const destination = await getDestination(drive, params.folderId);
  const weekFolderId = await weeklyFolder(drive, params.folderId, week, destination.driveId);
  const wanted = new Set(params.keys);
  const { data } = await drive.files.list({
    q: `'${weekFolderId}' in parents and trashed=false`,
    fields: `files(id,name,webViewLink,appProperties),nextPageToken`,
    pageSize: 1000,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    ...(destination.driveId ? { corpora: "drive", driveId: destination.driveId } : {}),
  });
  if (data.nextPageToken) throw new Error("The weekly Drive folder contains too many files to verify in one pass.");
  const files = (data.files ?? []).filter(file => wanted.has(file.appProperties?.[IMPORT_KEY] ?? ""));
  if (files.length !== wanted.size) throw new Error("One or more imported HCP photos are not yet visible in Drive.");
  return {
    weekFolderName: week,
    weekFolderId,
    files: files.map(file => ({
      id: file.id ?? "",
      link: file.webViewLink || (file.id ? `https://drive.google.com/open?id=${encodeURIComponent(file.id)}` : ""),
      name: file.name ?? "Housecall-Pro-photo",
    })).filter(file => file.id),
  };
}
