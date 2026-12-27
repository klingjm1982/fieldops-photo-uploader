import { google, type drive_v3 } from "googleapis";
import { readServiceAccount } from "@/app/lib/googleServiceAccount";

const HEIC_EXT_RE = /\.(heic|heif)$/i;

type PreparedUploadFile = {
  buffer: Buffer;
  originalName: string;
  finalOriginalName: string;
  mimeType: string;
  notes: string[];
};

// ---------- ISO week helpers ----------
type LocalTimeParts = {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
  offset: string;
  date: string;
  iso: string;
  fileStamp: string;
};

function timeZoneOffset(date: Date, timeZone: string, parts: Omit<LocalTimeParts, "offset" | "date" | "iso" | "fileStamp">) {
  const localAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  const offsetMinutes = Math.round((localAsUtc - date.getTime()) / 60000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
}

export function localTimeParts(date: Date, timeZone: string): LocalTimeParts {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    formatted.find((part) => part.type === type)?.value ?? "00";
  const parts = {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second"),
  };
  const offset = timeZoneOffset(date, timeZone, parts);
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const localTime = `${parts.hour}:${parts.minute}:${parts.second}`;

  return {
    ...parts,
    offset,
    date: localDate,
    iso: `${localDate}T${localTime}${offset}`,
    fileStamp: `${localDate}T${parts.hour}-${parts.minute}-${parts.second}${offset.replace(":", "")}`,
  };
}

function getISOWeekFromLocalDate(parts: Pick<LocalTimeParts, "year" | "month" | "day">) {
  const d = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return { year: d.getUTCFullYear(), week: weekNo };
}
export function weekFolderName(parts: Pick<LocalTimeParts, "year" | "month" | "day">) {
  const { year, week } = getISOWeekFromLocalDate(parts);
  // Keep service-calendar years separate at the ISO year boundary.
  const calendarYear = Number(parts.year);
  const calendarWeek = year < calendarYear ? 0 : year > calendarYear ? 53 : week;
  return `${calendarYear}-W${String(calendarWeek).padStart(2, "0")}`;
}

export function datePartsFromServiceDate(serviceDate: string) {
  const match = serviceDate.match(/^(20\d{2})-([01]\d)-([0-3]\d)$/);
  if (!match) return null;
  return { year: match[1], month: match[2], day: match[3], date: serviceDate };
}

export async function getDriveClient(timeout?: number) {
  const { clientEmail, privateKey } = readServiceAccount();
  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/drive"],
  });
  await auth.authorize();
  return google.drive({ version: "v3", auth, timeout });
}

// ---------- Drive helpers ----------
// Return one exact child or fail on ambiguity rather than silently choose a duplicate.
async function uniqueChildFolder(
  drive: drive_v3.Drive, parentFolderId: string, name: string, sharedDriveId?: string
) {
  const escaped = name.replace(/'/g, "\\'");
  const { data } = await drive.files.list({
    q: `mimeType='application/vnd.google-apps.folder' and name='${escaped}' and '${parentFolderId}' in parents and trashed=false`,
    fields: "files(id,name),nextPageToken,incompleteSearch",
    pageSize: 2,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    ...(sharedDriveId ? { corpora: "drive", driveId: sharedDriveId } : {}),
  });
  if (data.incompleteSearch || data.nextPageToken || (data.files?.length ?? 0) > 1) {
    throw new Error("Ambiguous destination folders; review duplicates in Drive.");
  }
  return data.files?.[0]?.id || null;
}

export async function findOrCreateWeeklySubfolder(
  drive: drive_v3.Drive,
  parentFolderId: string,
  name: string,
  sharedDriveId?: string,
) {
  const serviceYear = /^(20\d{2})-W\d{2}$/.exec(name)?.[1];
  // Existing property IDs remain stable. Once the year archive exists, late
  // photos for that year are routed into it, never into the current year.
  const archiveId = serviceYear
    ? await uniqueChildFolder(drive, parentFolderId, `${serviceYear} Archive`, sharedDriveId)
    : null;
  const rootWeek = await uniqueChildFolder(drive, parentFolderId, name, sharedDriveId);
  const archivedWeek = archiveId
    ? await uniqueChildFolder(drive, archiveId, name, sharedDriveId)
    : null;
  if (rootWeek && archivedWeek && rootWeek !== archivedWeek) {
    throw new Error("Week exists both in property root and archive; review before uploading.");
  }
  if (archivedWeek || rootWeek) return (archivedWeek || rootWeek) as string;
  const destination = archiveId || parentFolderId;
  // Recheck the destination before creating to reduce concurrent duplicates.
  const concurrent = await uniqueChildFolder(drive, destination, name, sharedDriveId);
  if (concurrent) return concurrent;
  const created = await drive.files.create({
    requestBody: { name, mimeType: "application/vnd.google-apps.folder", parents: [destination] },
    fields: "id",
    supportsAllDrives: true,
  });
  if (!created.data.id) throw new Error("Drive did not confirm the weekly folder.");
  return created.data.id as string;
}

export async function getWebViewLink(drive: drive_v3.Drive, fileId: string) {
  const meta = await drive.files.get({
    fileId,
    fields: "webViewLink",
    supportsAllDrives: true,
  });
  return String(meta.data.webViewLink || "");
}

function isHeicUpload(file: File) {
  const type = String(file.type || "").toLowerCase();
  return type.includes("heic") || type.includes("heif") || HEIC_EXT_RE.test(file.name || "");
}

function jpgNameForHeic(name: string) {
  const safeBase = (name || "upload.heic").replace(/\.(heic|heif)$/i, "");
  return `${safeBase || "upload"}.jpg`;
}

export async function prepareUploadFile(file: File): Promise<PreparedUploadFile> {
  const originalName = file.name || "upload.jpg";
  const inputBuffer = Buffer.from(await file.arrayBuffer());

  if (!isHeicUpload(file)) {
    return {
      buffer: inputBuffer,
      originalName,
      finalOriginalName: originalName,
      mimeType: file.type || "image/jpeg",
      notes: [],
    };
  }

  try {
    const mod = await import("heic-convert");
    const convert = (mod.default || mod) as unknown as (params: {
      buffer: Buffer;
      format: "JPEG";
      quality: number;
    }) => Promise<ArrayBuffer | Buffer>;
    const output = await convert({ buffer: inputBuffer, format: "JPEG", quality: 0.82 });
    const jpgName = jpgNameForHeic(originalName);
    const outputBuffer = Buffer.isBuffer(output) ? output : Buffer.from(new Uint8Array(output));
    return {
      buffer: outputBuffer,
      originalName,
      finalOriginalName: jpgName,
      mimeType: "image/jpeg",
      notes: [`Converted ${originalName} from HEIC/HEIF to ${jpgName}`],
    };
  } catch (error) {
    console.error("HEIC conversion failed:", error);
    throw new Error(`Could not convert ${originalName} from HEIC to JPG. Please retry or upload a JPEG version.`);
  }
}
