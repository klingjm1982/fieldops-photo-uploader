import { createHash } from "node:crypto";

export const HCP_API = "https://api.housecallpro.com";
export const API_JOB_ID = /^job_[a-zA-Z0-9_-]{1,128}$/;
const PHOTO_NAME = /\.(jpe?g|png|webp|heic|heif|gif|tiff?|avif|bmp)$/i;

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function numberLabel(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : text(value);
}

export function jobAddress(job: Record<string, unknown>) {
  const address = object(job.address);
  return [address.street, address.street_line_2, address.city, address.state, address.zip]
    .map(text)
    .filter(Boolean)
    .join(", ");
}

export function jobCustomerName(job: Record<string, unknown>) {
  const customer = object(job.customer);
  const company = text(customer.company) || text(customer.company_name);
  if (company) return company;
  const display = text(customer.display_name) || text(customer.name);
  if (display) return display;
  return [customer.first_name, customer.last_name].map(text).filter(Boolean).join(" ");
}

export function housecallGet(url: URL, apiKey: string) {
  return fetch(url, {
    cache: "no-store",
    redirect: "error",
    headers: { Authorization: `Token ${apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
}

export async function fetchHcpJob(jobId: string, apiKey: string) {
  if (!API_JOB_ID.test(jobId)) throw new Error("Invalid Housecall Pro job ID.");
  const url = new URL(`/jobs/${jobId}`, HCP_API);
  url.searchParams.append("expand[]", "attachments");
  const response = await housecallGet(url, apiKey);
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, job: null };
  }

  const job = object(await response.json());
  return { status: response.status, job: job.id === jobId ? job : null };
}

export function hcpAddressKey(job: Record<string, unknown>) {
  const address = object(job.address);
  const id = numberLabel(address.id);
  if (/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return id;

  // Some job responses may omit the address ID. Use an exact, complete address in that case.
  const [street, unit, city, state, zip] = [address.street, address.street_line_2, address.city, address.state, address.zip]
    .map(value => text(value).normalize("NFKC").toLowerCase().replace(/\s+/g, " "));
  if (!street || !city || !state || !zip) return "";
  const key = createHash("sha256").update(JSON.stringify([street, unit, city, state, zip])).digest("hex");
  return `address_${key}`;
}

function photoUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port) return url;
  } catch {
    // Omit invalid attachment URLs from the pilot.
  }
  return null;
}

export function inspectAttachment(value: unknown, jobId: string) {
  const attachment = object(value);
  const name = text(attachment.file_name) || text(attachment.filename) || text(attachment.name);
  const mimeType = text(attachment.content_type) || text(attachment.mime_type);
  const url = photoUrl(text(attachment.url) || text(attachment.download_url) || text(attachment.file_url));
  const isPhoto = mimeType.startsWith("image/") || PHOTO_NAME.test(name) || PHOTO_NAME.test(url?.pathname ?? "");
  const sourceId = numberLabel(attachment.id) || (url ? url.hostname + url.pathname : "");
  const key = sourceId ? createHash("sha256").update(JSON.stringify([jobId, sourceId])).digest("hex") : "";

  return {
    url,
    summary: {
      name,
      mimeType,
      isPhoto,
      key,
      downloadHost: url?.hostname ?? null,
      fields: Object.keys(attachment).sort(),
    },
  };
}
