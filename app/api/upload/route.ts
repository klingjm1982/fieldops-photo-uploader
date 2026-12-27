import { NextResponse, after } from "next/server";
import { Readable } from "stream";
import { findOrCreateNamedPhoto, NAMED_PHOTO_FIELDS, originalPhotoNameKey, photoNameScope } from "@/app/lib/photoNameDedup";
import { photoSyncStore } from "@/app/lib/hcpPhotoSyncStore";
import sgMail from "@sendgrid/mail";
import { appendUploadLogRow, recordUploadError, findActiveSiteFolder } from "@/app/lib/uploadLog";
import {
  datePartsFromServiceDate,
  findOrCreateWeeklySubfolder,
  getDriveClient,
  localTimeParts,
  prepareUploadFile,
  weekFolderName,
} from "@/app/lib/photoUploadStorage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;
const MAX_PHOTO_BYTES = 3_500_000;

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 1000);
}

type ReceiptFile = { driveFileId: string; webViewLink: string; originalFilename: string; sourceId: string; duplicate: boolean };
type Context = Parameters<typeof recordUploadError>[0];

async function sendUploadEmail(params: { to: string; from: string; subject: string; text: string }) {
  const key = process.env.SENDGRID_API_KEY;
  if (!key) throw new Error("Missing SENDGRID_API_KEY");
  sgMail.setApiKey(key);
  await sgMail.send(params);
}

export async function POST(req: Request) {
  let context: Context = { stage: "request", message: "" };
  // A browser may report failures that happen before a multipart request reaches this
  // handler, e.g. an oversized/undecodable image. Treat these as unverified diagnostics.
  if (req.headers.get("content-type")?.includes("application/json")) {
    try {
      const event = await req.json();
      if (!event || event.type !== "client-upload-error" ||
          !["preparation", "network", "response", "size"].includes(event.stage) ||
          typeof event.folderId !== "string" || !/^[A-Za-z0-9_-]{10,150}$/.test(event.folderId) ||
          typeof event.serviceDate !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(event.serviceDate)) {
        return NextResponse.json({ ok: false }, { status: 400 });
      }
      const small = (v: unknown, max = 250) => typeof v === "string" ? v.slice(0, max) : "";
      const site = await findActiveSiteFolder(small(event.address));
      if (site.folderId !== event.folderId) return NextResponse.json({ ok: false }, { status: 400 });
      const recorded = await recordUploadError({
        stage: "client-" + event.stage, message: small(event.message, 500),
        address: small(event.address), siteId: small(event.siteId, 150),
        folderId: event.folderId, serviceDate: event.serviceDate, filename: small(event.filename),
      });
      return NextResponse.json({ ok: recorded }, { status: recorded ? 200 : 503 });
    } catch {
      return NextResponse.json({ ok: false }, { status: 400 });
    }
  }

  const confirmed: ReceiptFile[] = [];
  try {
    const form = await req.formData();
    const files = form.getAll("files").filter((value) => value instanceof File) as File[];
    const suppliedOriginals = form.getAll("originalFilenames");
    const single = form.get("file");
    if (!files.length && single instanceof File) files.push(single);
    const folderId = String(form.get("folderId") ?? "").trim();
    const siteId = String(form.get("siteId") ?? "");
    const displayName = String(form.get("displayName") ?? "");
    const requestedDate = String(form.get("serviceDate") ?? "").trim();
    const uploadedBy = String(form.get("uploadedBy") ?? "");
    const notes = String(form.get("notes") ?? "");
    const requestedCustomer = String(form.get("customer") ?? "");
    const now = localTimeParts(new Date(), process.env.SERVICE_TIME_ZONE || "America/Chicago");
    const serviceParts = datePartsFromServiceDate(requestedDate) ?? now;
    const serviceDate = serviceParts.date;
    context = { stage: "validation", message: "", address: displayName, siteId, folderId, serviceDate };

    const validDate = !requestedDate || (datePartsFromServiceDate(requestedDate) &&
      !Number.isNaN(Date.parse(requestedDate)) && new Date(requestedDate).toISOString().slice(0, 10) === requestedDate);
    if (!files.length || !validDate || !/^[A-Za-z0-9_-]{10,150}$/.test(folderId)) {
      await recordUploadError({ ...context, message: "Missing photos or invalid site folder/service date" });
      return NextResponse.json({ ok: false, count: 0, message: "Select a valid site, service date and photo." }, { status: 400 });
    }

    const drive = await getDriveClient(25_000);
    const reserve = photoSyncStore().reserve;
    context.stage = "weekly-folder";
    const weekName = weekFolderName(serviceParts);
    const weekFolderId = await findOrCreateWeeklySubfolder(drive, folderId, weekName);
    if (!weekFolderId) throw new Error("Could not confirm destination folder");
    const weekFolderLink = `https://drive.google.com/drive/folders/${weekFolderId}`;
    let customer = "";
    let routingDestination = "unassigned";
    const newlyLogged: ReceiptFile[] = [];
    let firstFailure: { message: string; status: number } | undefined;

    for (const [index, file] of files.entries()) {
      let event: Context = { ...context, filename: file.name, stage: "preparation" };
      try {
        if (file.size > MAX_PHOTO_BYTES || file.size === 0) {
          firstFailure ??= { message: "One photo is empty or too large. Choose a smaller, valid photo.", status: 413 };
          await recordUploadError({ ...event, message: "Empty or oversized prepared photo" });
          continue;
        }
        // Preserve the initial name even after phone compression/HEIC conversion.
        const supplied = suppliedOriginals.length === files.length ? suppliedOriginals[index] : undefined;
        const originalName = typeof supplied === "string" && originalPhotoNameKey(supplied) ? supplied : file.name;
        const nameScope = photoNameScope(folderId, serviceDate, originalName);
        let sourceId = "manual-" + nameScope;
        event = { ...event, filename: originalName, stage: "drive", sourceId };
        const prepared = await prepareUploadFile(file);
        const original = prepared.finalOriginalName;
        const originalFilename = originalName === original ? original : `${originalName} -> ${original}`;
        const result = await findOrCreateNamedPhoto({
          drive, folderId, weekFolderId, serviceDate, originalName, reserve,
          create: async (id, scope) => {
            const finalName = `${serviceDate}_uploaded-${now.fileStamp}_${original.replace(/[^\w.\-]+/g, "_")}`;
            const created = await drive.files.create({
              requestBody: {
                id, name: finalName, parents: [weekFolderId],
                appProperties: { originalNameKey: scope, uploadKey: sourceId, uploadLogState: "pending", uploadedAt: now.iso, serviceDate },
              },
              media: { mimeType: prepared.mimeType, body: Readable.from(prepared.buffer) },
              fields: NAMED_PHOTO_FIELDS, supportsAllDrives: true,
            });
            return created.data;
          },
        });
        const stored = result.file;
        // Reuse the original retry marker for legacy files; never create a new log
        // entry just because the same file was compressed differently.
        sourceId = stored.appProperties?.uploadKey || sourceId;
        const driveFileId = stored.id;
        if (!driveFileId) throw new Error("Google Drive did not return a file ID");
        const webViewLink = stored.webViewLink || `https://drive.google.com/file/d/${driveFileId}/view`;
        event = { ...event, stage: "sheet", driveFileId };
        const logResult = await appendUploadLogRow({
          timestampISO: stored.appProperties?.uploadedAt || stored.createdTime || now.iso,
          serviceDate, address: displayName, siteId, addressFolderId: folderId,
          weekFolderName: weekName, weekFolderId,
          driveFileIds: [driveFileId], driveLinks: [webViewLink], originalFilenames: [originalFilename],
          uploadedBy, notes: [notes, ...prepared.notes].filter(Boolean).join(" | "),
          customer: requestedCustomer, sourceId,
        });
        customer = logResult.customer;
        routingDestination = logResult.route;
        const receipt = { driveFileId, webViewLink, originalFilename, sourceId, duplicate: result.alreadyStored && !logResult.appended };
        confirmed.push(receipt);
        if (logResult.appended) newlyLogged.push(receipt);

        // Mark the Drive file as independently recoverable if the sheet was unavailable.
        // A failure here cannot invalidate an already-confirmed log row.
        try {
          if (stored.appProperties?.uploadKey && stored.appProperties.uploadLogState !== "logged") await drive.files.update({
            fileId: driveFileId, requestBody: { appProperties: { uploadLogState: "logged" } }, supportsAllDrives: true,
          });
        } catch (error) {
          await recordUploadError({ ...event, stage: "drive-metadata", message: errorMessage(error) });
        }
      } catch (error) {
        await recordUploadError({ ...event, message: errorMessage(error) });
        firstFailure ??= {
          status: 503,
          message: event.stage === "sheet"
            ? "Photo is in Drive, but its upload log was not confirmed. Retry the same photo."
            : "Photo could not be confirmed in Drive. Retry the same photo.",
        };
      }
    }

    // The scheduled morning queue builder groups confirmed Drive/Sheets writes.
    // Email is optional and does not block a confirmed receipt.
    if (newlyLogged.length) {
      const finalContext = { ...context, sourceId: newlyLogged[0].sourceId, driveFileId: newlyLogged[0].driveFileId };
      after(async () => {
        try {
          const to = process.env.NOTIFY_EMAIL_TO || "";
          const from = process.env.NOTIFY_EMAIL_FROM || "";
          if (!to || !from) throw new Error("Missing NOTIFY_EMAIL_TO or NOTIFY_EMAIL_FROM");
          await sendUploadEmail({
            to, from,
            subject: `FIELD OPS Photo Upload (${newlyLogged.length}): ${displayName}`,
            text: `Confirmed photo upload\nAddress: ${displayName}\nSiteId: ${siteId}\nService Date: ${serviceDate}\nFiles: ${newlyLogged.length}\nFolder: ${weekFolderLink}\n${newlyLogged.map(file => file.webViewLink).join("\n")}`,
          });
        } catch (error) {
          await recordUploadError({ ...finalContext, stage: "email", message: errorMessage(error) });
        }
      });
    }

    const complete = !firstFailure && confirmed.length === files.length;
    return NextResponse.json({
      ok: complete, count: confirmed.length, expectedCount: files.length,
      message: firstFailure?.message || (complete ? "Drive and upload log confirmed" : "Not all photos confirmed"),
      duplicateCount: confirmed.filter(file => file.duplicate).length,
      weekFolderName: weekName, weekFolderId, weekFolderLink,
      routedTo: { siteId, address: displayName, addressFolderId: folderId },
      serviceDate, files: confirmed, sheet: { logged: complete },
      routing: { customer, destination: routingDestination },
      email: { scheduled: newlyLogged.length > 0 },
    }, { status: complete ? 200 : firstFailure?.status ?? 503 });
  } catch (error) {
    await recordUploadError({ ...context, message: errorMessage(error) });
    return NextResponse.json({
      ok: false, count: confirmed.length, files: confirmed, sheet: { logged: false },
      message: "Upload was not confirmed. Keep your original photos and retry.",
    }, { status: 503 });
  }
}
