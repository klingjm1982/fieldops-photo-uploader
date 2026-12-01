import { google } from "googleapis";
import { readServiceAccount } from "@/app/lib/googleServiceAccount";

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

export async function appendUploadLogRow(params: {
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
  customer?: string;
  sourceId?: string;
}) {
  const sheetId = process.env.GOOGLE_SHEET_ID;
  const tab = process.env.GOOGLE_UPLOADS_TAB || "UploadsLog";
  if (!sheetId) throw new Error("Missing GOOGLE_SHEET_ID");

  const sheets = await getSheetsClient();
  const headerResp = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${tab}!A1:U1`,
  });
  const headers = headerResp.data.values?.[0] ?? [];
  const requiredHeaders = [
    [10, "serviceDate"],
    [20, "Customer"],
  ] as const;
  const headerUpdates = requiredHeaders.filter(([index, value]) =>
    String(headers[index] ?? "").trim().toLowerCase() !== value.toLowerCase()
  );
  if (headerUpdates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: headerUpdates.map(([index, value]) => ({
          range: `${tab}!${String.fromCharCode(65 + index)}1`,
          values: [[value]],
        })),
      },
    });
  }

  if (params.sourceId) {
    const existing = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: `${tab}!J2:J`,
    });
    const marker = `[source:${params.sourceId}]`;
    if ((existing.data.values ?? []).some(row => String(row[0] ?? "").includes(marker))) return false;
  }

  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: `${tab}!A:U`,
    valueInputOption: "USER_ENTERED",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [[
      params.timestampISO,
      params.address,
      params.siteId,
      params.addressFolderId,
      params.weekFolderName,
      `${params.driveFileIds.length} file(s)`,
      params.driveLinks.join("\n"),
      params.originalFilenames.join("\n"),
      params.uploadedBy || "",
      [params.notes, params.sourceId ? `[source:${params.sourceId}]` : ""].filter(Boolean).join(" "),
      params.serviceDate,
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      params.customer || "",
    ]] },
  });
  return true;
}
