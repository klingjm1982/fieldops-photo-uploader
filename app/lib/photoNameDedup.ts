import { createHash } from "node:crypto";
import type { drive_v3 } from "googleapis";

const PHOTO_FIELDS = "id,name,mimeType,parents,webViewLink,createdTime,appProperties,trashed";
const EXTENSION = /\.(jpe?g|png|webp|heic|heif|gif|tiff?|avif|bmp)$/i;
const STAMP = /^(\d{4}-\d{2}-\d{2})_uploaded-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}[+-]\d{4}_(.+)$/i;

export type PhotoReservation = { fileId: string; folderId: string; serviceDate: string };
export type ReserveNamedPhoto = (key: string, folderId: string, date: string, chooseId: () => Promise<string>) => Promise<PhotoReservation>;

// The original photo name is independent of the upload timestamp and image
// conversion. Keep the entire basename; never deduplicate by IMG_ prefix.
export function originalPhotoNameKey(filename: string) {
  let value = filename.split(/[\\/]/).pop()?.trim() || "";
  // Some users re-select a Drive-exported filename. Strip only our exact stamp.
  for (let i = 0; i < 3; i++) {
    const stamped = STAMP.exec(value);
    if (!stamped) break;
    value = stamped[2];
  }
  if (!EXTENSION.test(value)) return "";
  return value.replace(EXTENSION, "").normalize("NFKC").replace(/[^\w.\-]+/g, "_").toLowerCase();
}

export function photoNameScope(folderId: string, serviceDate: string, originalName: string) {
  const name = originalPhotoNameKey(originalName);
  if (!name) throw new Error("Original photo filename is missing or unsupported.");
  return createHash("sha256").update(JSON.stringify([folderId, serviceDate, name])).digest("hex");
}

export function isSameStoredPhoto(file: drive_v3.Schema$File, folderId: string, serviceDate: string, originalName: string) {
  if (!file.id || file.trashed || !file.mimeType?.startsWith("image/")) return false;
  const scope = photoNameScope(folderId, serviceDate, originalName);
  if (file.appProperties?.originalNameKey) return file.appProperties.originalNameKey === scope;
  // Recognize existing pre-update files, including those moved into the year archive.
  const match = STAMP.exec(file.name ?? "");
  return !!match && match[1] === serviceDate &&
    originalPhotoNameKey(match[2]) === originalPhotoNameKey(originalName);
}

export function driveLinkId(link: string) {
  return /(?:\/d\/|[?&]id=)([A-Za-z0-9_-]+)/.exec(link)?.[1] || "";
}

function hasCode(error: unknown, status: number) {
  return typeof error === "object" && error !== null && "code" in error && Number(error.code) === status;
}

async function getStored(drive: drive_v3.Drive, id: string) {
  try {
    const { data } = await drive.files.get({ fileId: id, fields: PHOTO_FIELDS, supportsAllDrives: true });
    return data;
  } catch (error) {
    if (hasCode(error, 404)) return null;
    throw error;
  }
}

export async function findOrCreateNamedPhoto(params: {
  drive: drive_v3.Drive;
  folderId: string;
  weekFolderId: string;
  serviceDate: string;
  originalName: string;
  sharedDriveId?: string;
  reserve: ReserveNamedPhoto;
  preferredId?: string;
  create: (id: string, scope: string) => Promise<drive_v3.Schema$File>;
}) {
  const { drive, folderId, weekFolderId, serviceDate, originalName, sharedDriveId } = params;
  const scope = photoNameScope(folderId, serviceDate, originalName);
  // A durable Firestore reservation chooses one Drive ID even when two uploads
  // arrive on different Vercel instances, or from HCP and the uploader at once.
  const reservation = await params.reserve("filename-v1-" + scope, folderId, serviceDate, async () => {
    let pageToken: string | undefined;
    const matches: drive_v3.Schema$File[] = [];
    do {
      const { data } = await drive.files.list({
        q: "'" + weekFolderId + "' in parents and trashed=false",
        fields: "files(" + PHOTO_FIELDS + "),nextPageToken,incompleteSearch",
        pageSize: 1000, pageToken, supportsAllDrives: true, includeItemsFromAllDrives: true,
        ...(sharedDriveId ? { corpora: "drive", driveId: sharedDriveId } : {}),
      });
      if (data.incompleteSearch) throw new Error("Drive duplicate check is incomplete.");
      matches.push(...(data.files ?? []).filter(file => isSameStoredPhoto(file, folderId, serviceDate, originalName)));
      pageToken = data.nextPageToken || undefined;
    } while (pageToken);
    matches.sort((a, b) => (a.createdTime || "").localeCompare(b.createdTime || "") || (a.id || "").localeCompare(b.id || ""));
    if (matches[0]?.id) return matches[0].id;
    if (params.preferredId) return params.preferredId;
    const { data } = await drive.files.generateIds({ count: 1, space: "drive" });
    if (!data.ids?.[0]) throw new Error("Drive did not reserve a photo ID.");
    return data.ids[0];
  });
  if (!reservation.fileId || reservation.folderId !== folderId || reservation.serviceDate !== serviceDate) {
    throw new Error("Photo filename reservation has a conflicting destination.");
  }
  const verify = (file: drive_v3.Schema$File) => {
    if (file.id !== reservation.fileId || !file.parents?.includes(weekFolderId) ||
        !isSameStoredPhoto(file, folderId, serviceDate, originalName)) {
      throw new Error("Previously reserved photo does not match its property, date or filename. Review before retrying.");
    }
    return file;
  };
  const existing = await getStored(drive, reservation.fileId);
  if (existing) return { file: verify(existing), alreadyStored: true };
  try {
    return { file: verify(await params.create(reservation.fileId, scope)), alreadyStored: false };
  } catch (error) {
    if (!hasCode(error, 409)) throw error;
    const winner = await getStored(drive, reservation.fileId);
    if (!winner) throw new Error("Drive is still confirming the same photo. Retry without uploading a new copy.");
    return { file: verify(winner), alreadyStored: true };
  }
}

export const NAMED_PHOTO_FIELDS = PHOTO_FIELDS;
