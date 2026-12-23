import { NextResponse, after } from "next/server";
import { Readable } from "stream";
import { createHash } from "node:crypto";
import sgMail from "@sendgrid/mail";
import { buildCorrigoQueue } from "@/app/lib/corrigoSync";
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

type ReceiptFile = { driveFileId: string; webViewLink: string; originalFilename: string; sourceId: string };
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
    context.stage = "weekly-folder";
    const weekName = weekFolderName(serviceParts);
    const weekFolderId = await findOrCreateWeeklySubfolder(drive, folderId, weekName);
    if (!weekFolderId) throw new Error("Could not confirm destination folder");
    const weekFolderLink = `https://drive.google.com/drive/folders/${weekFolderId}`;
    let customer = "";
    let routingDestination = "unassigned";
    const newlyLogged: ReceiptFile[] = [];
    let firstFailure: { message: string; status: number } | undefined;

    for (const file of files) {
      let event: Context = { ...context, filename: file.name, stage: "preparation" };
      try {
        if (file.size > MAX_PHOTO_BYTES || file.size === 0) {
          firstFailure ??= { message: "One photo is empty or too large. Choose a smaller, valid photo.", status: 413 };
          await recordUploadError({ ...event, message: "Empty or oversized prepared photo" });
          continue;
        }
        // Stable across network retries and selecting the identical original again.
        // Scope by property and actual service day to preserve legitimate later visits.
        const hash = createHash("sha256");
        hash.update(JSON.stringify([folderId, serviceDate, file.name]));
        hash.update(Buffer.from(await file.arrayBuffer()));
        const sourceId = "manual-" + hash.digest("hex");
        event = { ...event, stage: "drive", sourceId };
        const existing = await drive.files.list({
          q: `trashed=false and '${weekFolderId}' in parents and appProperties has { key='uploadKey' and value='${sourceId}' }`,
          fields: "files(id,webViewLink,createdTime,appProperties)",
          pageSize: 100,
          supportsAllDrives: true, includeItemsFromAllDrives: true,
          orderBy: "createdTime",
        });
        const prepared = await prepareUploadFile(file);
        const original = prepared.finalOriginalName;
        const originalFilename = prepared.originalName === original ? original : `${prepared.originalName} -> ${original}`;
        let stored = existing.data.files?.find(item => Boolean(item.id));
        if (!stored) {
          const finalName = `${serviceDate}_uploaded-${now.fileStamp}_${original.replace(/[^\w.\-]+/g, "_")}`;
          const created = await drive.files.create({
            requestBody: {
              name: finalName, parents: [weekFolderId],
              appProperties: { uploadKey: sourceId, uploadLogState: "pending", uploadedAt: now.iso, serviceDate },
            },
            media: { mimeType: prepared.mimeType, body: Readable.from(prepared.buffer) },
            fields: "id,webViewLink,createdTime,appProperties", supportsAllDrives: true,
          });
          stored = created.data;
        }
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
        const receipt = { driveFileId, webViewLink, originalFilename, sourceId };
        confirmed.push(receipt);
        if (logResult.appended) newlyLogged.push(receipt);

        // Mark the Drive file as independently recoverable if the sheet was unavailable.
        // A failure here cannot invalidate an already-confirmed log row.
        try {
          if (stored.appProperties?.uploadLogState !== "logged") await drive.files.update({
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

    // Preserve the existing sequential Corrigo queue build. It is downstream of
    // confirmed Drive/Sheets writes, so a queue error never invalidates a receipt.
    if (confirmed.length && routingDestination === "corrigo") {
      try { await buildCorrigoQueue(serviceDate.slice(0, 7)); }
      catch (error) { await recordUploadError({ ...context, sourceId: confirmed[0].sourceId, driveFileId: confirmed[0].driveFileId, stage: "corrigo", message: errorMessage(error) }); }
    }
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
