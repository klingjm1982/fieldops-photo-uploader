import { NextResponse } from "next/server";
import { google } from "googleapis";
import { Readable } from "stream";
import sgMail from "@sendgrid/mail";
import { readServiceAccount } from "@/app/lib/googleServiceAccount";
import { buildCorrigoQueue } from "@/app/lib/corrigoSync";

import {
  datePartsFromServiceDate,
  findOrCreateWeeklySubfolder,
  getDriveClient,
  getWebViewLink,
  localTimeParts,
  prepareUploadFile,
  weekFolderName,
} from "@/app/lib/photoUploadStorage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// ---------- Email helper (SendGrid) ----------
async function sendUploadEmail(params: { to: string; from: string; subject: string; text: string }) {
  const key = process.env.SENDGRID_API_KEY;
  if (!key) throw new Error("Missing SENDGRID_API_KEY");
  sgMail.setApiKey(key);
  await sgMail.send({
    to: params.to,
    from: params.from,
    subject: params.subject,
    text: params.text,
  });
}

async function getSheetsClient() {
  const { clientEmail, privateKey } = readServiceAccount();
  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  await auth.authorize();
  return google.sheets({ version: "v4", auth });
}

// ---------- Sheets append helper ----------
async function appendUploadLogRow(params: {
  timestampISO: string;
  serviceDate: string;
  address: string;
  siteId: string;
  addressFolderId: string;
  weekFolderName: string;
  weekFolderId: string;
  driveFileIds: string[];
  driveLinks: string[];
  originalFilenames: string[];
  uploadedBy?: string;
  notes?: string;
}) {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const tab = process.env.GOOGLE_UPLOADS_TAB || "UploadsLog";
  if (!sheetId) throw new Error("Missing GOOGLE_SHEET_ID");

  const sheets = await getSheetsClient();
  const headerResp = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${tab}!A1:K1`,
  });
  const headers = headerResp.data.values?.[0] ?? [];
  const hasServiceDateHeader = headers.some((header) => String(header ?? "").trim().toLowerCase() === "servicedate");
  if (!hasServiceDateHeader) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${tab}!K1`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [["serviceDate"]] },
    });
  }

  // One row summary. Store multiple links/ids as newline-separated text.
  const values = [[
    params.timestampISO,
    params.address,
    params.siteId,
    params.addressFolderId,
    params.weekFolderName,
    `${params.driveFileIds.length} file(s)`,                   // DriveFileId column becomes “count”
    params.driveLinks.join("\n"),                              // DriveLink column: list of links
    params.originalFilenames.join("\n"),                       // OriginalFilename column: list
    params.uploadedBy || "",
    params.notes || "",
    params.serviceDate,
  ]];

  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: `${tab}!A:K`,
    valueInputOption: "USER_ENTERED",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values },
  });
}

// ---------- API handler ----------
export async function POST(req: Request) {
  try {
    const form = await req.formData();

    // Accept multiple files: "files" (preferred) or fallback to single "file"
    const files = form.getAll("files").filter((x) => x instanceof File) as File[];
    const single = form.get("file");
    if (files.length === 0 && single instanceof File) files.push(single);

    const folderId = String(form.get("folderId") ?? "");
    const siteId = String(form.get("siteId") ?? "");
    const displayName = String(form.get("displayName") ?? "");
    const requestedServiceDate = String(form.get("serviceDate") ?? "").trim();
    const uploadedBy = String(form.get("uploadedBy") ?? "");
    const notes = String(form.get("notes") ?? "");

    if (files.length === 0) {
      return NextResponse.json({ message: "Missing files" }, { status: 400 });
    }
    if (!folderId) {
      return NextResponse.json({ message: "Missing folderId (select a site)" }, { status: 400 });
    }

    const drive = await getDriveClient();

    const timeZone = process.env.SERVICE_TIME_ZONE || "America/Chicago";
    const now = new Date();
    const localNow = localTimeParts(now, timeZone);
    const requestedServiceParts = datePartsFromServiceDate(requestedServiceDate);
    const serviceDate = requestedServiceParts?.date ?? localNow.date;
    const serviceParts = requestedServiceParts ?? localNow;
    const weekName = weekFolderName(serviceParts);

    // One weekly folder operation per batch
    const weekFolderId = await findOrCreateWeeklySubfolder(drive, folderId, weekName);
    const weekFolderLink = await getWebViewLink(drive, weekFolderId);

    // Upload all files
    const driveFileIds: string[] = [];
    const driveLinks: string[] = [];
    const originalFilenames: string[] = [];
    const conversionNotes: string[] = [];

    for (const f of files) {
      const prepared = await prepareUploadFile(f);
      const bodyStream = Readable.from(prepared.buffer);

      const original = prepared.finalOriginalName;
      conversionNotes.push(...prepared.notes);
      const safeName = original.replace(/[^\w.\-]+/g, "_");
      const finalName = `${serviceDate}_uploaded-${localNow.fileStamp}_${safeName}`;

      const created = await drive.files.create({
        requestBody: {
          name: finalName,
          parents: [weekFolderId],
        },
        media: {
          mimeType: prepared.mimeType,
          body: bodyStream,
        },
        fields: "id,webViewLink",
        supportsAllDrives: true,
      });

      const id = String(created.data.id || "");
      const link = String(created.data.webViewLink || "");
      if (id) driveFileIds.push(id);
      driveLinks.push(link || "");
      originalFilenames.push(
        prepared.originalName === prepared.finalOriginalName
          ? original
          : `${prepared.originalName} -> ${prepared.finalOriginalName}`
      );
    }

    // Sheet status
    let sheetLogged = false;
    let sheetError: string | null = null;
    let corrigoQueueCreated = 0;
    let corrigoQueueError: string | null = null;

    try {
      await appendUploadLogRow({
        timestampISO: localNow.iso,
        serviceDate,
        address: displayName,
        siteId,
        addressFolderId: folderId,
        weekFolderName: weekName,
        weekFolderId,
        driveFileIds,
        driveLinks,
        originalFilenames,
        uploadedBy,
        notes: [notes, ...conversionNotes].filter(Boolean).join(" | "),
      });
      sheetLogged = true;

      try {
        const month = serviceDate.slice(0, 7);
        const result = await buildCorrigoQueue(month);
        corrigoQueueCreated = result.created;
      } catch (err: any) {
        corrigoQueueError = err?.message ?? String(err);
        console.error("Corrigo queue build failed after upload:", err);
      }
    } catch (err: any) {
      sheetError = err?.message ?? String(err);
      console.error("UploadsLog append failed:", err);
    }

    // Email status (one email per batch)
    let emailSent = false;
    let emailError: string | null = null;

    try {
      const to = process.env.NOTIFY_EMAIL_TO || "";
      const from = process.env.NOTIFY_EMAIL_FROM || "";
      if (!to || !from) throw new Error("Missing NOTIFY_EMAIL_TO or NOTIFY_EMAIL_FROM");

      const linkList = driveLinks.filter(Boolean).slice(0, 20).join("\n"); // keep email reasonable

      await sendUploadEmail({
        to,
        from,
        subject: `FIELD OPS Photo Upload (${driveFileIds.length}): ${displayName}`,
        text:
          `New photo batch uploaded\n\n` +
          `Address: ${displayName}\n` +
          `SiteId: ${siteId}\n` +
          `Service Date: ${serviceDate}\n` +
          `Week Folder: ${weekName}\n` +
          `Week Folder Link: ${weekFolderLink}\n` +
          `Files Uploaded: ${driveFileIds.length}\n` +
          (uploadedBy ? `Uploaded By: ${uploadedBy}\n` : "") +
          (notes ? `Notes: ${notes}\n` : "") +
          `\nFile Links (up to 20):\n${linkList}\n` +
          `\nTimestamp: ${localNow.iso}\n`,
      });

      emailSent = true;
    } catch (err: any) {
      emailError = err?.message ?? String(err);
      console.error("Email send failed:", err);
    }

    return NextResponse.json({
      ok: true,
      count: driveFileIds.length,
      weekFolderName: weekName,
      weekFolderId,
      weekFolderLink,
      routedTo: {
        siteId,
        address: displayName,
        addressFolderId: folderId,
      },
      serviceDate,
      files: driveFileIds.map((id, i) => ({
        driveFileId: id,
        webViewLink: driveLinks[i] || "",
        originalFilename: originalFilenames[i] || "",
      })),
      sheet: { logged: sheetLogged, error: sheetError },
      corrigoQueue: { created: corrigoQueueCreated, error: corrigoQueueError },
      email: { sent: emailSent, error: emailError },
    });
  } catch (e: any) {
    console.error("Upload error:", e);
    return NextResponse.json({ message: e?.message ?? "Upload failed" }, { status: 500 });
  }
}
