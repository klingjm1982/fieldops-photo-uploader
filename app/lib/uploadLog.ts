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

function normalizeHeader(value: unknown) {
  return String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function headerIndex(headers: unknown[], names: string[]) {
  const wanted = new Set(names.map(normalizeHeader));
  return headers.findIndex(header => wanted.has(normalizeHeader(header)));
}

function cell(row: unknown[], index: number) {
  return index < 0 ? "" : String(row[index] ?? "").trim();
}

export type CustomerRoute = "corrigo" | "servicechannel" | "unassigned";

export function routeForCustomer(customer: string): CustomerRoute {
  const normalized = customer.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized === "take5" || normalized.startsWith("take5oil")) return "corrigo";
  if (normalized.includes("chipotle")) return "servicechannel";
  return "unassigned";
}

async function customerForFolder(
  sheets: ReturnType<typeof google.sheets>,
  spreadsheetId: string,
  folderId: string
) {
  if (!folderId) return "";
  const sitesTab = process.env.GOOGLE_SITES_TAB || "Sites";
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sitesTab}!A:F`,
  });
  const [headers = [], ...rows] = response.data.values ?? [];
  const folderIndex = headerIndex(headers, ["folderId", "addressFolderId", "driveFolderId"]);
  const customerIndex = headerIndex(headers, ["Client", "clientName", "customer"]);
  if (folderIndex < 0 || customerIndex < 0) return "";
  const match = rows.find(row => cell(row, folderIndex) === folderId);
  return match ? cell(match, customerIndex) : "";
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
  const matchedCustomer = await customerForFolder(
    sheets,
    sheetId,
    params.addressFolderId || params.siteId
  );
  const customer = matchedCustomer || params.customer?.trim() || "";
  const route = matchedCustomer ? routeForCustomer(matchedCustomer) : "unassigned";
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
    if ((existing.data.values ?? []).some(row => String(row[0] ?? "").includes(marker))) {
      return { appended: false, customer, route, matchedByFolderId: Boolean(matchedCustomer) };
    }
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
      customer,
    ]] },
  });
  return { appended: true, customer, route, matchedByFolderId: Boolean(matchedCustomer) };
}
