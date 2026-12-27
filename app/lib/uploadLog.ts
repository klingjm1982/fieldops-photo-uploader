import { google } from "googleapis";
import { driveLinkId } from "@/app/lib/photoNameDedup";
import { photoSyncStore } from "@/app/lib/hcpPhotoSyncStore";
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

async function readSiteRows(sheets: ReturnType<typeof google.sheets>, spreadsheetId: string) {
  const sitesTab = process.env.GOOGLE_SITES_TAB || "Sites";
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sitesTab}!A:F`,
  }, { timeout: 10_000 });
  return response.data.values ?? [];
}

const SITE_ADDRESS_WORDS: Record<string, string> = {
  north: "n", south: "s", east: "e", west: "w",
  northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw",
  street: "st", road: "rd", avenue: "ave", boulevard: "blvd",
  drive: "dr", lane: "ln", court: "ct", parkway: "pkwy", highway: "hwy",
  circle: "cir", suite: "ste",
};

function normalizeSiteAddress(address: string) {
  return address.normalize("NFKC").toLowerCase()
    .replace(/\b(\d{5})-\d{4}$/, "$1")
    .replace(/\./g, "")
    .replace(/,/g, " ")
    .replace(/\bbelt\s+line\b/g, "beltline")
    .trim()
    .split(/\s+/)
    .map(word => Object.hasOwn(SITE_ADDRESS_WORDS, word) ? SITE_ADDRESS_WORDS[word] : word)
    .join(" ");
}

type SiteFolderMatch = { folderId: string; reason: string; matchedAddress?: string };

export function matchSiteFolder(values: unknown[][], address: string, missingZipCustomer = ""): SiteFolderMatch {
  const key = normalizeSiteAddress(address);
  const complete = /^\d+\S* .+ [a-z]{2} \d{5}$/.test(key);
  // Only the HCP worker opts in, with a recognized customer and a street/city/state match.
  // Never remove a supplied ZIP or use a partial/fuzzy street match.
  const allowMissingZip = !complete && /^\d+\S* .+ [a-z]{2}$/.test(key) &&
    routeForCustomer(missingZipCustomer) !== "unassigned";
  if (!complete && !allowMissingZip) return { folderId: "", reason: "sites_address_incomplete" };
  const sheetKey = (value: string) => {
    const normalized = normalizeSiteAddress(value);
    if (!/^\d+\S* .+ [a-z]{2} \d{5}$/.test(normalized)) return "";
    return allowMissingZip ? normalized.replace(/ \d{5}$/, "") : normalized;
  };
  const [headers = [], ...rows] = values;
  const addressIndex = headerIndex(headers, ["address", "serviceAddress"]);
  const folderIndex = headerIndex(headers, ["folderId", "addressFolderId", "driveFolderId"]);
  const activeIndex = headerIndex(headers, ["active"]);
  const customerIndex = headerIndex(headers, ["Client", "clientName", "customer"]);
  if ([addressIndex, folderIndex, activeIndex, customerIndex].includes(-1)) {
    throw new Error("The Sites tab is missing required destination columns.");
  }
  const matches = rows.filter(row =>
    cell(row, activeIndex).toUpperCase() === "Y" &&
    sheetKey(cell(row, addressIndex)) === key
  );
  if (matches.length === 0) return { folderId: "", reason: "sites_address_not_found" };
  if (matches.length > 1) return { folderId: "", reason: "sites_address_ambiguous" };
  const folderId = cell(matches[0], folderIndex);
  if (!/^[a-zA-Z0-9_-]{10,150}$/.test(folderId)) return { folderId: "", reason: "sites_folder_invalid" };
  const route = routeForCustomer(cell(matches[0], customerIndex));
  if (route === "unassigned") return { folderId: "", reason: "sites_client_unassigned" };
  if (allowMissingZip && route !== routeForCustomer(missingZipCustomer)) {
    return { folderId: "", reason: "sites_customer_mismatch" };
  }
  const matchedAddress = cell(matches[0], addressIndex);
  const fullKey = normalizeSiteAddress(matchedAddress);
  // The upload log also uses this ID to resolve the customer. Reject conflicting ownership.
  const conflict = rows.some(row =>
    cell(row, folderIndex) === folderId &&
    (normalizeSiteAddress(cell(row, addressIndex)) !== fullKey ||
      routeForCustomer(cell(row, customerIndex)) !== route)
  );
  return conflict ? { folderId: "", reason: "sites_folder_conflict" } : { folderId, reason: "", matchedAddress };
}

export async function findActiveSiteFolder(address: string, missingZipCustomer = "") {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) throw new Error("Missing GOOGLE_SHEET_ID");
  const sheets = await getSheetsClient();
  return matchSiteFolder(await readSiteRows(sheets, spreadsheetId), address, missingZipCustomer);
}

async function customerForFolder(
  sheets: ReturnType<typeof google.sheets>,
  spreadsheetId: string,
  folderId: string
) {
  if (!folderId) return "";
  const [headers = [], ...rows] = await readSiteRows(sheets, spreadsheetId);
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
  // Serialize check-and-append by property and actual service date, so a manual
  // receipt and HCP batch cannot create competing rows for the same Drive ID.
  const release = await photoSyncStore().claimUploadLog(params.addressFolderId || params.siteId, params.serviceDate);
  if (!release) throw new Error("Another photo receipt is being saved. Retry to confirm the same Drive file.");
  try {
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
  
    // A Drive file may be reused by HCP and the manual uploader. Check the
    // actual file ID, not just the source marker, before appending another row.
    const existing = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${tab}!D2:K` });
    const rows = existing.data.values ?? [];
    const marker = params.sourceId ? `[source:${params.sourceId}]` : "";
    const prior = marker ? rows.find(row => String(row[6] ?? "").includes(marker)) : undefined;
    if (prior && params.sourceId?.startsWith("manual-") &&
        !params.driveFileIds.every(id => String(prior[3] ?? "").split(/\r?\n/).some(link => driveLinkId(link) === id))) {
      throw new Error("Upload key exists with a different Drive link; reconciliation required");
    }
    const logged = new Set<string>();
    for (const row of rows) {
      for (const link of String(row[3] ?? "").split(/\r?\n/)) {
        const id = driveLinkId(link);
        if (!id || !params.driveFileIds.includes(id)) continue;
        if (String(row[0] ?? "").trim() !== params.addressFolderId ||
            (String(row[7] ?? "").trim() && String(row[7]).trim() !== params.serviceDate)) {
          throw new Error("Photo is already logged against a different property or service date; reconciliation required");
        }
        logged.add(id);
      }
    }
    const pending = params.driveFileIds.map((id, i) => ({ id, link: params.driveLinks[i], filename: params.originalFilenames[i] }))
      .filter(item => !logged.has(item.id));
    if (!pending.length) return { appended: false, customer, route, matchedByFolderId: Boolean(matchedCustomer) };
    if (pending.some(item => !item.link || driveLinkId(item.link) !== item.id)) {
      throw new Error("Could not verify the Drive link before logging photos");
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
        `${pending.length} file(s)`,
        pending.map(item => item.link).join("\n"),
        pending.map(item => item.filename || "").join("\n"),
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
  } finally {
    // A receipt already confirmed in Sheets must not fail on lease release.
    await release().catch(() => undefined);
  }
}


// Durable operational failures, independent of Vercel's short runtime-log retention.
// This is intentionally a separate tab so an error cannot be mistaken for a service.
export async function recordUploadError(params: {
  stage: string;
  message: string;
  address?: string;
  siteId?: string;
  folderId?: string;
  serviceDate?: string;
  filename?: string;
  sourceId?: string;
  driveFileId?: string;
}) {
  const safe = (value: string | undefined, max = 500) => String(value ?? "").slice(0, max);
  const row = [
    new Date().toISOString(), safe(params.stage, 50), safe(params.address),
    safe(params.siteId, 150), safe(params.folderId, 150), safe(params.serviceDate, 30),
    safe(params.filename, 250), safe(params.sourceId, 100), safe(params.driveFileId, 150),
    safe(params.message, 1000),
  ];
  // Keep a structured fallback if Sheets is down, without logging photo bytes or credentials.
  console.error("Photo upload event", JSON.stringify({ stage: row[1], siteId: row[3], serviceDate: row[5], sourceId: row[7], driveFileId: row[8], message: row[9] }));
  try {
    const spreadsheetId = process.env.GOOGLE_SHEET_ID;
    if (!spreadsheetId) throw new Error("Missing GOOGLE_SHEET_ID");
    const sheets = await getSheetsClient();
    const tab = "UploadErrors";
    const opts = { timeout: 8_000 };
    const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets(properties(title))" }, opts);
    if (!meta.data.sheets?.some(s => s.properties?.title === tab)) {
      try {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests: [{ addSheet: { properties: { title: tab, gridProperties: { frozenRowCount: 1, columnCount: 10 } } } }] },
        }, opts);
      } catch (error) {
        const fresh = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets(properties(title))" }, opts);
        if (!fresh.data.sheets?.some(s => s.properties?.title === tab)) throw error;
      }
    }
    await sheets.spreadsheets.values.update({
      spreadsheetId, range: `${tab}!A1:J1`, valueInputOption: "RAW",
      requestBody: { values: [["Timestamp UTC", "Stage", "Address", "Site ID", "Address Folder ID", "Service date", "Filename", "Upload key", "Drive file ID", "Error"]] },
    }, opts);
    await sheets.spreadsheets.values.append({
      spreadsheetId, range: `${tab}!A:J`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS",
      requestBody: { values: [row] },
    }, opts);
    return true;
  } catch {
    console.error("UploadErrors persistence unavailable; see structured Photo upload event above.");
    return false;
  }
}
