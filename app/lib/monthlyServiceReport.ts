import { google, sheets_v4 } from "googleapis";
import { readServiceAccount } from "@/app/lib/googleServiceAccount";
import {
  firstHeaderIndex,
  isValidWorkOrderValue,
  quoteSheetTitle,
  normalizeAddress,
  workOrderSiteListTab,
} from "@/app/lib/siteSubCompanyOverrides";

export type MonthlyStatus = "OK" | "LOW" | "MISSING" | "NO_SERVICE";

export type MonthlyServiceRow = {
  month: string;
  siteId: string;
  workOrderNumber: string;
  address: string;
  clientName: string;
  subCompany: string;
  subEmail: string;
  expectedServices: number;
  completedServices: number;
  missingServices: number;
  subPrice: number;
  invoiceAmount: number;
  lastUploadDate: string;
  status: MonthlyStatus;
};

type SiteRow = {
  siteId: string;
  locationNumber: string;
  aliases: string[];
  folderId: string;
  address: string;
  clientName: string;
  subCompany: string;
  subEmail: string;
  expectedServices: number;
  subPrice: number;
  workOrdersByMonth: Map<string, string>;
  active: boolean;
};

type MonthlyReportResult = {
  month: string;
  months: string[];
  summary: MonthlyServiceRow[];
  missed: MonthlyServiceRow[];
};

type RefreshMonthlyReportOptions = {
  force?: boolean;
  writeSheets?: boolean;
};

const SUMMARY_TAB = "MonthlyServiceSummary";
const MISSED_TAB = "MissedServices";
const EXPECTATIONS_TAB = "MonthlyServiceExpectations";
const REPORT_CACHE_TTL_MS = 60_000;
const reportCache = new Map<string, { expiresAt: number; report: MonthlyReportResult }>();
const EXPECTATIONS_HEADERS = ["month", "siteId", "expectedServices", "notes"];
const SUMMARY_HEADERS = [
  "month",
  "siteId",
  "workOrderNumber",
  "address",
  "clientName",
  "subCompany",
  "subEmail",
  "expectedServices",
  "completedServices",
  "missingServices",
  "subPrice",
  "invoiceAmount",
  "lastUploadDate",
  "status",
];

export async function getSheetsClient() {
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
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function headerIndex(headers: unknown[], names: string[], fallback: number) {
  const normalized = headers.map(normalizeHeader);
  const wanted = names.map(normalizeHeader);
  const index = normalized.findIndex((h) => wanted.includes(h));
  return index >= 0 ? index : fallback;
}

function hasHeader(headers: unknown[], names: string[]) {
  const normalized = headers.map(normalizeHeader);
  const wanted = names.map(normalizeHeader);
  return normalized.some((h) => wanted.includes(h));
}

function cell(row: unknown[], index: number) {
  if (index < 0) return "";
  return String(row[index] ?? "").trim();
}

function parseActive(value: string) {
  if (!value) return true;
  return !["n", "no", "false", "inactive", "0"].includes(value.trim().toLowerCase());
}

function parseNumber(value: string, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

function monthNumberFromWorkOrderHeader(header: unknown) {
  const normalized = normalizeHeader(header);
  if (MONTH_NAMES.includes(normalized)) return String(MONTH_NAMES.indexOf(normalized) + 1).padStart(2, "0");
  if (!normalized.includes("workorders") && !normalized.includes("wo")) return "";

  const monthIndex = MONTH_NAMES.findIndex((name) => normalized.includes(name));
  return monthIndex >= 0 ? String(monthIndex + 1).padStart(2, "0") : "";
}

function validFolderId(value: string) {
  return isValidWorkOrderValue(value) && /^[A-Za-z0-9_-]{15,}$/.test(value);
}

function stateFromAddress(address: string) {
  return address.toUpperCase().match(/\b([A-Z]{2})[ ,]+\d{5}\b/)?.[1] ?? "";
}

function isTake5(site: SiteRow) {
  return /^(take\s*5(?: oil change)?|driven brands)$/i.test(site.clientName.trim());
}

// State-specific rules take precedence over the blanket monthly default.
// Other states are determined from their actual work orders rather than assumed inactive.
const STATE_SCHEDULE: Record<string, Record<string, number>> = {
  "2026-12": { TX: 1, FL: 1, LA: 1, AZ: 1, GA: 0, SC: 0 },
};

function isSiteHeaderRow(siteId: string, address: string) {
  const normalizedSiteId = normalizeHeader(siteId);
  const normalizedAddress = normalizeHeader(address);
  return (
    normalizedAddress.includes("address") ||
    normalizedAddress.includes("displayname") ||
    normalizedSiteId.includes("siteid") ||
    normalizedSiteId.includes("folderid")
  );
}

function dateOnlyParts(value: string) {
  const match = value.trim().match(/^(20\d{2})-([01]\d)-([0-3]\d)/);
  if (!match) return null;
  return { month: `${match[1]}-${match[2]}`, date: `${match[1]}-${match[2]}-${match[3]}` };
}

function localDateParts(value: string, timeZone: string, dateOnly = false) {
  if (dateOnly) return dateOnlyParts(value);

  const normalizedValue = value.trim().replace(
    /^(20\d{2}-[01]\d-[0-3]\d)(\d{2}:\d{2})/,
    "$1T$2"
  );
  const date = new Date(normalizedValue);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;

  if (!year || !month || !day) return null;
  return { month: `${year}-${month}`, date: `${year}-${month}-${day}` };
}

function currentMonth(timeZone: string) {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  return `${year}-${month}`;
}

function rowToValues(row: MonthlyServiceRow) {
  return [
    row.month,
    row.siteId,
    row.workOrderNumber,
    row.address,
    row.clientName,
    row.subCompany,
    row.subEmail,
    row.expectedServices,
    row.completedServices,
    row.missingServices,
    row.subPrice,
    row.invoiceAmount,
    row.lastUploadDate,
    row.status,
  ];
}

async function ensureSheet(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  title: string,
  headers?: string[]
) {
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties.title",
  });
  const exists = meta.data.sheets?.some((s) => s.properties?.title === title);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title } } }],
      },
    });
  }

  if (!headers) return;

  const current = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${title}!A1:Z1`,
  });

  if ((current.data.values ?? []).length > 0) return;

  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${title}!A1:${String.fromCharCode(64 + headers.length)}1`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [headers] },
  });
}

async function replaceTab(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  title: string,
  rows: unknown[][]
) {
  await ensureSheet(sheets, spreadsheetId, title);
  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: `${title}!A:N`,
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${title}!A1:N${Math.max(rows.length, 1)}`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: rows },
  });
}

function parseSites(rows: unknown[][]): SiteRow[] {
  const [maybeHeaders = [], ...remainingRows] = rows;
  const knownHeaders = [
    "address",
    "displayName",
    "siteAddress",
    "siteId",
    "folderId",
    "active",
    "servicesPerMonth",
    "Subcontractor company",
  ];
  const headers = hasHeader(maybeHeaders, knownHeaders) ? maybeHeaders : [];
  const body = headers.length > 0 ? remainingRows : rows;
  const addressIdx = firstHeaderIndex(
    headers,
    [
      ["fullAddress", "full address"],
      ["address", "displayName", "siteAddress", "address1", "address 1"],
    ],
    0
  );
  const folderIdx = headerIndex(headers, ["folderId", "addressFolderId", "driveFolderId"], 1);
  const siteIdIdx = headerIndex(headers, ["siteId"], folderIdx);
  const activeIdx = headerIndex(headers, ["active", "isActive"], -1);
  const clientIdx = headerIndex(headers, ["clientName", "client", "customer"], -1);
  const locationIdx = headerIndex(headers, ["Location Number", "Site Number"], -1);
  const subCompanyIdx = headerIndex(
    headers,
    ["Subcontractor company", "subcontractorCompany", "subCompany", "subCompanyName", "market"],
    10
  );
  const subEmailIdx = firstHeaderIndex(
    headers,
    [
      ["emailAddress", "email address"],
      ["subEmail", "subcontractorEmail", "subcontractor email"],
    ],
    -1
  );
  const expectedIdx = headerIndex(
    headers,
    ["servicesPerMonth", "expectedServices", "expectedServicesPerMonth"],
    -1
  );
  const subPriceIdx = headerIndex(headers, ["subPrice", "Sub Price", "subServicePrice"], -1);
  const workOrderIndexes = headers
    .map((header, index) => ({ index, monthNumber: monthNumberFromWorkOrderHeader(header) }))
    .filter((item) => item.monthNumber);

  return body
    .map((r) => {
      const locationNumber = cell(r, locationIdx);
      const ids = [cell(r, siteIdIdx), cell(r, folderIdx)].filter(validFolderId);
      const siteId = ids[0] || (isValidWorkOrderValue(locationNumber) ? `location:${locationNumber}` : "");
      const workOrdersByMonth = new Map<string, string>();
      for (const item of workOrderIndexes) {
        const workOrderNumber = cell(r, item.index);
        if (isValidWorkOrderValue(workOrderNumber)) {
          workOrdersByMonth.set(item.monthNumber, workOrderNumber);
        }
      }

      return {
        siteId,
        locationNumber,
        aliases: ids,
        folderId: validFolderId(cell(r, folderIdx)) ? cell(r, folderIdx) : "",
        address: cell(r, addressIdx),
        clientName: cell(r, clientIdx) || "Driven Brands",
        subCompany: cell(r, subCompanyIdx),
        subEmail: cell(r, subEmailIdx),
        expectedServices: parseNumber(cell(r, expectedIdx), 0),
        subPrice: parseNumber(cell(r, subPriceIdx), 0),
        workOrdersByMonth,
        active: parseActive(cell(r, activeIdx)),
      };
    })
    .filter((s) => s.siteId && s.address)
    .filter((s) => !isSiteHeaderRow(s.siteId, s.address));
}

function parseLegacySites(rows: unknown[][]): SiteRow[] {
  const [maybeHeaders = [], ...remainingRows] = rows;
  const headers = hasHeader(maybeHeaders, ["address", "folderId", "active"]) ? maybeHeaders : [];
  const body = headers.length > 0 ? remainingRows : rows;
  const addressIdx = firstHeaderIndex(headers, [["address", "displayName", "siteAddress"]], 0);
  const folderIdx = headerIndex(headers, ["folderId", "addressFolderId", "driveFolderId", "siteId"], 1);
  const activeIdx = headerIndex(headers, ["active", "isActive"], 2);
  const subCompanyIdx = headerIndex(headers, ["subCompany", "subcontractorCompany", "market"], 3);
  const expectedIdx = headerIndex(headers, ["servicesPerMonth", "expectedServices"], 4);
  const clientIdx = headerIndex(headers, ["clientName", "client"], 5);

  return body
    .map((row) => {
      const address = cell(row, addressIdx);
      const folderId = cell(row, folderIdx);
      return {
        siteId: folderId,
        locationNumber: "",
        aliases: [folderId],
        folderId,
        address,
        clientName: cell(row, clientIdx) || "Driven Brands",
        subCompany: cell(row, subCompanyIdx),
        subEmail: "",
        expectedServices: parseNumber(cell(row, expectedIdx), 0),
        subPrice: 0,
        workOrdersByMonth: new Map<string, string>(),
        active: parseActive(cell(row, activeIdx)),
      };
    })
    .filter((s) => validFolderId(s.siteId) && s.address)
    .filter((s) => !isSiteHeaderRow(s.siteId, s.address));
}

function siteKeys(site: SiteRow) {
  return [
    ...site.aliases.filter(validFolderId).map(id => `id:${id}`),
    ...(site.locationNumber ? [`location:${site.locationNumber}`] : []),
    ...(site.address ? [`address:${normalizeAddress(site.address)}`] : []),
  ];
}

function mergeSiteRows(primary: SiteRow[], fallback: SiteRow[]) {
  const merged: SiteRow[] = [];
  const index = new Map<string, SiteRow>();
  for (const [rows, legacy] of [[primary, false], [fallback, true]] as const) {
    for (const site of rows) {
      const keys = siteKeys(site);
      const matches = new Set(keys.map(key => index.get(key)).filter((v): v is SiteRow => Boolean(v)));
      // Do not merge two different location numbers on an ambiguous address.
      const existing = matches.size === 1 ? [...matches][0] : undefined;
      if (existing && (!site.locationNumber || !existing.locationNumber || site.locationNumber === existing.locationNumber)) {
        existing.aliases = [...new Set([...existing.aliases, ...site.aliases])];
        existing.locationNumber ||= site.locationNumber;
        if (!validFolderId(existing.siteId) && validFolderId(site.siteId)) existing.siteId = site.siteId;
        existing.folderId ||= site.folderId;
        existing.subCompany ||= site.subCompany;
        existing.subEmail ||= site.subEmail;
        existing.subPrice ||= site.subPrice;
        existing.expectedServices ||= site.expectedServices;
        for (const [month, wo] of site.workOrdersByMonth) {
          if (!existing.workOrdersByMonth.has(month)) existing.workOrdersByMonth.set(month, wo);
        }
        if (legacy) {
          existing.active = existing.active && site.active;
          if (site.clientName !== "Driven Brands") existing.clientName = site.clientName;
        }
        for (const key of [...keys, ...siteKeys(existing)]) index.set(key, existing);
      } else {
        merged.push(site);
        for (const key of keys) if (!index.has(key)) index.set(key, site);
      }
    }
  }
  return merged;
}

function uniqueIndex<T>(entries: Iterable<[string, T]>) {
  const result = new Map<string, T | null>();
  for (const [key, value] of entries) {
    if (!key) continue;
    if (!result.has(key)) result.set(key, value);
    else if (result.get(key) !== value) result.set(key, null);
  }
  return result;
}

function applyDecemberWorkOrders(sites: SiteRow[], rows: unknown[][]) {
  const [headers = [], ...body] = rows;
  const folderIdx = headerIndex(headers, ["Folder ID"], -1);
  const numberIdx = headerIndex(headers, ["Site Number", "Location Number"], -1);
  const woIdx = headerIndex(headers, ["WO Number", "Work Order Number"], -1);
  const addressIdx = headerIndex(headers, ["Service Location", "Full Address"], -1);
  if (woIdx < 0 || numberIdx < 0 || addressIdx < 0) throw new Error("December work order tab has unexpected headers.");
  const byKey = uniqueIndex(sites.flatMap(site => siteKeys(site).map(key => [key, site] as [string, SiteRow])));
  const result = new Map<string, string>();
  for (const row of body) {
    const wo = cell(row, woIdx);
    const address = cell(row, addressIdx);
    const number = cell(row, numberIdx);
    const folder = cell(row, folderIdx);
    if (!isValidWorkOrderValue(wo) || !address || !isValidWorkOrderValue(number)) continue;
    let site = byKey.get(`location:${number}`) || (validFolderId(folder) && byKey.get(`id:${folder}`)) || byKey.get(`address:${normalizeAddress(address)}`);
    if (!site) {
      site = {
        siteId: validFolderId(folder) ? folder : `location:${number}`,
        locationNumber: number, aliases: validFolderId(folder) ? [folder] : [],
        folderId: validFolderId(folder) ? folder : "", address, clientName: "Take5",
        subCompany: "", subEmail: "", expectedServices: 1, subPrice: 0,
        workOrdersByMonth: new Map(), active: true,
      };
      sites.push(site);
      for (const key of siteKeys(site)) if (!byKey.has(key)) byKey.set(key, site);
    }
    if (validFolderId(folder) && !site.aliases.includes(folder)) site.aliases.push(folder);
    result.set(wo, site.siteId);
    site.workOrdersByMonth.set("12", wo);
  }
  return result;
}

function parseMonthlyExpectations(rows: unknown[][]) {
  const [maybeHeaders = [], ...remainingRows] = rows;
  const headers = hasHeader(maybeHeaders, ["month", "expectedServices"]) ? maybeHeaders : [];
  const body = headers.length > 0 ? remainingRows : rows;
  const monthIdx = headerIndex(headers, ["month"], 0);
  const siteIdx = headerIndex(headers, ["siteId", "folderId", "addressFolderId"], 1);
  const expectedIdx = headerIndex(headers, ["expectedServices", "servicesPerMonth"], 2);
  const expectations = new Map<string, number>();

  for (const row of body) {
    const month = cell(row, monthIdx);
    const siteId = cell(row, siteIdx);
    const expectedServices = parseNumber(cell(row, expectedIdx), -1);
    if (!month || expectedServices < 0) continue;

    const normalizedSiteId = /^state:/i.test(siteId) ? `state:${siteId.slice(6).toUpperCase()}` : siteId && !["all", "default", "*"].includes(siteId.toLowerCase()) ? siteId : "*";
    expectations.set(`${month}::${normalizedSiteId}`, expectedServices);
  }

  return expectations;
}

function parseUploads(rows: unknown[][], timeZone: string, sites: SiteRow[], workOrders: Map<string, string>, decemberOrders: Map<string, string>) {
  const [maybeHeaders = [], ...remainingRows] = rows;
  const headers = hasHeader(maybeHeaders, ["timestamp", "timestampISO", "uploadedAt", "siteId"])
    ? maybeHeaders
    : [];
  const body = headers.length > 0 ? remainingRows : rows;
  const timestampIdx = headerIndex(headers, ["timestamp", "timestampISO", "uploadedAt"], 0);
  const siteIdIdx = headerIndex(headers, ["siteId"], 2);
  const addressFolderIdIdx = headerIndex(headers, ["addressFolderId", "folderId", "driveFolderId"], 3);
  const countIdx = headerIndex(headers, ["count", "fileCount", "driveFileId"], 5);
  const linksIdx = headerIndex(headers, ["driveLinks", "driveLink"], 6);
  const filenamesIdx = headerIndex(headers, ["originalFilenames", "originalFilename"], 7);
  const notesIdx = headerIndex(headers, ["notes"], 9);
  const serviceDateIdx = headerIndex(headers, ["serviceDate", "service date"], -1);
  const addressIdx = headerIndex(headers, ["address", "siteAddress"], 1);
  const workOrderIdx = headerIndex(headers, ["Work Orders", "workOrderNumber"], 18);
  const byKey = uniqueIndex(sites.flatMap(site => siteKeys(site).map(key => [key, site] as [string, SiteRow])));
  const byWorkOrder = uniqueIndex([...workOrders].map(([key, wo]) => [`${key.split("::")[0]}::${wo}`, key.split("::")[1]] as [string, string]));
  for (const [wo, id] of decemberOrders) byWorkOrder.set(`2026-12::${wo}`, id);
  const groups = new Set<string>();
  const lastUploadByMonthSite = new Map<string, string>();
  const months = new Set<string>();

  for (const r of body) {
    const siteIds = Array.from(new Set([cell(r, siteIdIdx), cell(r, addressFolderIdIdx)].filter(Boolean)));
    const manualText = [cell(r, countIdx), cell(r, linksIdx), cell(r, filenamesIdx), cell(r, notesIdx)]
      .join(" ")
      .toLowerCase();
    const hasPhotoEvidence =
      /\d+\s*file/.test(cell(r, countIdx).toLowerCase()) ||
      isValidWorkOrderValue(cell(r, linksIdx)) ||
      isValidWorkOrderValue(cell(r, filenamesIdx));
    const isManualUpload = !hasPhotoEvidence || manualText.includes("manual") || manualText.includes("no photo");
    const parts = localDateParts(cell(r, timestampIdx), timeZone, isManualUpload);
    const serviceParts = dateOnlyParts(cell(r, serviceDateIdx)) ?? parts;
    if (!serviceParts) continue;
    // Explicit manual service entries are retained; blank or error-only rows aren't evidence.
    if (!hasPhotoEvidence && !/\bmanual\b/.test(manualText)) continue;
    const matched = new Set(siteIds.map(id => byKey.get(`id:${id}`)).filter((v): v is SiteRow => Boolean(v)));
    const addressMatch = byKey.get(`address:${normalizeAddress(cell(r, addressIdx))}`);
    const woSiteId = byWorkOrder.get(`${serviceParts.month}::${cell(r, workOrderIdx)}`);
    const site = matched.size === 1 ? [...matched][0] : matched.size === 0 ? addressMatch : null;
    const canonicalId = site?.siteId || (matched.size === 0 && woSiteId ? (byKey.get(`id:${woSiteId}`)?.siteId || woSiteId) : null);
    if (!canonicalId) continue;
    months.add(serviceParts.month);
    for (const siteId of [canonicalId]) {
      groups.add(`${serviceParts.month}::${siteId}::${serviceParts.date}`);
      const monthSiteKey = `${serviceParts.month}::${siteId}`;
      const currentLast = lastUploadByMonthSite.get(monthSiteKey);
      if (!currentLast || serviceParts.date > currentLast) {
        lastUploadByMonthSite.set(monthSiteKey, serviceParts.date);
      }
    }
  }

  const completedByMonthSite = new Map<string, number>();
  for (const key of groups) {
    const [month, siteId] = key.split("::");
    const monthSiteKey = `${month}::${siteId}`;
    completedByMonthSite.set(monthSiteKey, (completedByMonthSite.get(monthSiteKey) ?? 0) + 1);
  }

  return { completedByMonthSite, lastUploadByMonthSite, months };
}

function parseWorkOrders(rows: unknown[][]) {
  const [maybeHeaders = [], ...remainingRows] = rows;
  const headers = hasHeader(maybeHeaders, ["workOrderNumber", "siteId", "month"])
    ? maybeHeaders
    : [];
  const body = headers.length > 0 ? remainingRows : rows;
  const monthIdx = headerIndex(headers, ["month"], 0);
  const siteIdx = headerIndex(headers, ["siteId"], 1);
  const workOrderIdx = headerIndex(headers, ["workOrderNumber", "corrigoWorkOrderNumber"], 3);
  const activeIdx = headerIndex(headers, ["active"], 4);
  const workOrders = new Map<string, string>();

  for (const row of body) {
    const month = cell(row, monthIdx);
    const siteId = cell(row, siteIdx);
    const workOrderNumber = cell(row, workOrderIdx);
    const active = parseActive(cell(row, activeIdx));
    if (!month || !validFolderId(siteId) || !isValidWorkOrderValue(workOrderNumber) || !active) continue;
    workOrders.set(`${month}::${siteId}`, workOrderNumber);
  }

  return workOrders;
}

export async function refreshMonthlyServiceReport(
  monthParam?: string,
  options: RefreshMonthlyReportOptions = {}
) {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sitesTab = workOrderSiteListTab();
  const uploadsTab = process.env.GOOGLE_UPLOADS_TAB || "UploadsLog";
  const workOrdersTab = "CorrigoWorkOrders";
  const timeZone = process.env.SERVICE_TIME_ZONE || "America/Chicago";

  if (!spreadsheetId) throw new Error("Missing GOOGLE_SHEET_ID");

  const cacheKey = monthParam || "__current__";
  const cached = reportCache.get(cacheKey);
  if (!options.force && !options.writeSheets && cached && cached.expiresAt > Date.now()) {
    return cached.report;
  }

  const sheets = await getSheetsClient();
  const [sitesResp, fallbackSitesResp, uploadsResp, expectationsResp, workOrdersResp] = await Promise.all([
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteSheetTitle(sitesTab)}!A:AZ`,
    }),
    sheets.spreadsheets.values
      .get({
        spreadsheetId,
        range: "Sites!A:Z",
      })
      .catch(() => ({ data: { values: [] } })),
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${uploadsTab}!A:Z`,
    }),
    sheets.spreadsheets.values
      .get({
        spreadsheetId,
        range: `${EXPECTATIONS_TAB}!A:D`,
      })
      .catch(() => ({ data: { values: [] } })),
    sheets.spreadsheets.values
      .get({
        spreadsheetId,
        range: `${workOrdersTab}!A:Z`,
      })
      .catch(() => ({ data: { values: [] } })),
  ]);

  const sites = mergeSiteRows(
    parseSites(sitesResp.data.values ?? []),
    parseLegacySites(fallbackSitesResp.data.values ?? [])
  );
  const expectations = parseMonthlyExpectations(expectationsResp.data.values ?? []);
  const workOrders = parseWorkOrders(workOrdersResp.data.values ?? []);
  const decemberOrders = new Map<string, string>();
  const requestedMonth = monthParam || currentMonth(timeZone);
  if (requestedMonth === "2026-12") {
    const decemberResponse = await sheets.spreadsheets.values.get({
      spreadsheetId, range: "'December Work Orders'!A:K",
    });
    for (const [wo, id] of applyDecemberWorkOrders(sites, decemberResponse.data.values ?? [])) decemberOrders.set(wo, id);
  }
  const uploads = parseUploads(uploadsResp.data.values ?? [], timeZone, sites, workOrders, decemberOrders);
  const companyNames = new Map<string, string>();
  for (const site of sites) {
    const company = site.subCompany.trim().replace(/\s+/g, " ");
    const key = company.toLowerCase();
    if (!key) continue;
    const current = companyNames.get(key);
    if (!current || (current === current.toUpperCase() && company !== company.toUpperCase())) companyNames.set(key, company);
  }
  const availableMonths = Array.from(new Set([...uploads.months, ...[...workOrders.keys()].map(key => key.split("::")[0]), currentMonth(timeZone), requestedMonth])).sort().reverse();
  const reportMonths = [requestedMonth];

  const summary: MonthlyServiceRow[] = reportMonths
    .flatMap((month) =>
      sites.flatMap((site) => {
        const monthWorkOrderNumber = site.workOrdersByMonth.get(month.slice(5, 7)) ?? "";
        const monthSiteKey = `${month}::${site.siteId}`;
        const mappedWorkOrderNumber = [site.siteId, ...site.aliases].map(id => workOrders.get(`${month}::${id}`)).find(Boolean) ?? "";
        const workOrderNumber = month === "2026-12" ? monthWorkOrderNumber || mappedWorkOrderNumber : mappedWorkOrderNumber || monthWorkOrderNumber;
        const take5 = isTake5(site);
        const state = stateFromAddress(site.address);
        const stateExpected = take5 ? (expectations.get(`${month}::state:${state}`) ?? STATE_SCHEDULE[month]?.[state]) : undefined;
        const completedServices = uploads.completedByMonthSite.get(monthSiteKey) ?? 0;
        const scheduled = Boolean(workOrderNumber);
        if (!site.active && !scheduled) return [];
        const hasMonthColumn = (sitesResp.data.values?.[0] ?? []).some(h => monthNumberFromWorkOrderHeader(h) === month.slice(5, 7));
        if (take5 && hasMonthColumn && !scheduled && stateExpected !== 0 && !completedServices) return [];
        const expectedServices = stateExpected === 0 ? 0 :
          expectations.get(monthSiteKey) ??
          stateExpected ??
          (take5 ? expectations.get(`${month}::*`) ?? site.expectedServices :
            site.expectedServices || expectations.get(`${month}::*`) || 0);
        const missingServices = Math.max(expectedServices - completedServices, 0);
        const subPrice = site.subPrice;
        const invoiceAmount = completedServices * subPrice;
        const status: MonthlyStatus = expectedServices === 0 ? "NO_SERVICE" :
          completedServices >= expectedServices ? "OK" : completedServices > 0 ? "LOW" : "MISSING";

        return {
          month,
          siteId: site.siteId,
          workOrderNumber,
          address: site.address,
          clientName: site.clientName,
          subCompany: companyNames.get(site.subCompany.trim().replace(/\s+/g, " ").toLowerCase()) || "",
          subEmail: site.subEmail,
          expectedServices,
          completedServices,
          missingServices,
          subPrice,
          invoiceAmount,
          lastUploadDate: uploads.lastUploadByMonthSite.get(monthSiteKey) ?? "",
          status,
        };
      })
    )
    .sort((a, b) => {
      const statusOrder = { MISSING: 0, LOW: 1, OK: 2, NO_SERVICE: 3 };
      return (
        b.month.localeCompare(a.month) ||
        statusOrder[a.status] - statusOrder[b.status] ||
        a.clientName.localeCompare(b.clientName) ||
        a.subCompany.localeCompare(b.subCompany) ||
        a.address.localeCompare(b.address)
      );
    });

  const missed = summary.filter((row) => row.status === "LOW" || row.status === "MISSING");
  const report = { month: monthParam || reportMonths[0] || "", months: availableMonths, summary, missed };

  if (options.writeSheets) {
    await replaceTab(sheets, spreadsheetId, SUMMARY_TAB, [SUMMARY_HEADERS, ...summary.map(rowToValues)]);
    await replaceTab(sheets, spreadsheetId, MISSED_TAB, [SUMMARY_HEADERS, ...missed.map(rowToValues)]);
  }

  reportCache.set(cacheKey, { expiresAt: Date.now() + REPORT_CACHE_TTL_MS, report });
  return report;
}

export async function setMonthlyExpectedServices(params: {
  month: string;
  expectedServices: number;
  siteId?: string;
  notes?: string;
}) {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) throw new Error("Missing GOOGLE_SHEET_ID");

  const month = params.month.trim();
  const siteId = (params.siteId || "all").trim() || "all";
  const expectedServices = Number(params.expectedServices);
  if (!month) throw new Error("Missing month.");
  if (!Number.isFinite(expectedServices) || expectedServices < 0) {
    throw new Error("Expected services must be zero or greater.");
  }

  const sheets = await getSheetsClient();
  await ensureSheet(sheets, spreadsheetId, EXPECTATIONS_TAB, EXPECTATIONS_HEADERS);

  const valuesResp = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${EXPECTATIONS_TAB}!A:D`,
  });
  const values = valuesResp.data.values ?? [];
  const [maybeHeaders = [], ...remainingRows] = values;
  const headers = hasHeader(maybeHeaders, ["month", "expectedServices"])
    ? maybeHeaders
    : EXPECTATIONS_HEADERS;
  const rows = hasHeader(maybeHeaders, ["month", "expectedServices"]) ? remainingRows : values;
  const monthIdx = headerIndex(headers, ["month"], 0);
  const siteIdx = headerIndex(headers, ["siteId"], 1);
  const rowOffset = hasHeader(maybeHeaders, ["month", "expectedServices"]) ? 2 : 1;
  const normalizedSiteId = siteId.toLowerCase();
  const rowIndex = rows.findIndex(
    (row) => cell(row, monthIdx) === month && cell(row, siteIdx).toLowerCase() === normalizedSiteId
  );
  const rowValues = [month, siteId, expectedServices, params.notes ?? ""];

  if (rowIndex >= 0) {
    const sheetRowNumber = rowIndex + rowOffset;
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${EXPECTATIONS_TAB}!A${sheetRowNumber}:D${sheetRowNumber}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [rowValues] },
    });
  } else {
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${EXPECTATIONS_TAB}!A:D`,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [rowValues] },
    });
  }

  return refreshMonthlyServiceReport(month, { force: true, writeSheets: true });
}
