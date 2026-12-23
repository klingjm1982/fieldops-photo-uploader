import { createHash, timingSafeEqual } from "node:crypto";
import { fetchHcpJob, hcpAddressKey, inspectAttachment, jobAddress, jobCustomerName, object, text } from "@/app/lib/hcpJobs";
import { checkHcpDriveFolder, importedHcpPhotoBatch, importHcpPhoto, photoHostAllowed, PhotoImportError } from "@/app/lib/hcpPhotoImport";
import { photoSyncStore, type SyncJob } from "@/app/lib/hcpPhotoSyncStore";
import { localTimeParts } from "@/app/lib/photoUploadStorage";
import { appendUploadLogRow, findActiveSiteFolder } from "@/app/lib/uploadLog";
import { buildCorrigoQueue } from "@/app/lib/corrigoSync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MINUTE = 60_000;
type Store = ReturnType<typeof photoSyncStore>;

function authorized(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(request.headers.get("authorization") ?? ""), hash(`Bearer ${secret}`));
}

async function retry(store: Store, entry: SyncJob, reason: string, addressId?: string) {
  entry.attempts += 1;
  const dueAt = entry.attempts < 6 ? Date.now() + Math.min(2 ** entry.attempts, 30) * MINUTE : undefined;
  await store.update(entry, dueAt ? "retry" : "failed", dueAt, reason, addressId);
}

async function processJob(store: Store, entry: SyncJob, key: string, deadline: number) {
  const { job, status } = await fetchHcpJob(entry.jobId, key);
  if (!job) return retry(store, entry, `hcp_job_lookup_${status}`);

  const completed = Date.parse(text(object(job.work_timestamps).completed_at));
  if (!Number.isFinite(completed)) return retry(store, entry, "hcp_completion_not_visible");
  if (entry.completedAt && Date.parse(entry.completedAt) !== completed) {
    if (Date.parse(entry.completedAt) > completed) return retry(store, entry, "hcp_completion_not_visible");
    return store.update(entry, "superseded", undefined, "newer_completion_visible");
  }
  let addressId = hcpAddressKey(job);
  // A job without an HCP address ID may still identify a site unambiguously.
  // Only look up manually configured destinations for a genuine HCP address key.
  const configuredFolderId = addressId ? await store.destination(addressId) : null;
  if (configuredFolderId === "") {
    return store.update(entry, "skipped", undefined, "destination_not_enabled", addressId);
  }

  const sourceAddress = jobAddress(job);
  const customer = jobCustomerName(job);
  const serviceAddress = object(job.address);
  const hasStreetCityState = [serviceAddress.street, serviceAddress.city, serviceAddress.state]
    .every(value => Boolean(text(value)));
  const hasZip = serviceAddress.zip != null && String(serviceAddress.zip).trim() !== "";
  const hasFullAddress = hasStreetCityState && Boolean(text(serviceAddress.zip));
  const canMatchMissingZip = hasStreetCityState && !hasZip;
  // December 22 Aledo was independently confirmed in HCP by its job ID, completion
  // time, street/city/state, and unique active Sites row. Its API lacks usable
  // service-address metadata; the override is restricted to this event only.
  const aledoVerified = entry.jobId === "job_15b6caca060e4095ac3fc1ec84460e2d" &&
    completed === Date.parse("2026-12-22T18:27:30.000Z") && !addressId;
  const addressPart = (value: unknown) => text(value).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (aledoVerified) {
    // Never override a conflicting source field.
    const conflict = [[serviceAddress.street, "805 N FM 1187"], [serviceAddress.city, "Aledo"],
      [serviceAddress.state, "TX"], [serviceAddress.zip, "76008"]]
      .some(([value, expected]) => Boolean(addressPart(value)) && addressPart(value) !== addressPart(expected));
    if (conflict) return store.update(entry, "skipped", undefined, "verified_site_address_conflict");
    console.info("HCP verified Aledo recovery: address metadata", {
      jobId: entry.jobId, addressFields: Object.keys(serviceAddress).sort(),
      hasStreetCityState, hasZip, hasCustomerName: Boolean(customer),
    });
  }
  if (!configuredFolderId && !hasFullAddress && !canMatchMissingZip && !aledoVerified) {
    return store.update(entry, "skipped", undefined, "sites_address_incomplete", addressId);
  }
  const destination = configuredFolderId
    ? { folderId: configuredFolderId, reason: "", matchedAddress: undefined }
    : aledoVerified
      ? await findActiveSiteFolder("805 N FM 1187, Aledo, TX, 76008")
      : await findActiveSiteFolder(sourceAddress, canMatchMissingZip ? customer : "");
  const { folderId } = destination;
  if (aledoVerified && folderId !== "13TEKO3IQoUWmK-e8mRNcjfN-AMwgtsiq") {
    return store.update(entry, "skipped", undefined, "verified_site_folder_conflict");
  }
  if (!folderId) return store.update(entry, "skipped", undefined, destination.reason, addressId);
  // Preserve the verified canonical address and stable site identity for ZIP-less jobs.
  const address = destination.matchedAddress || sourceAddress;
  if (!addressId) addressId = `site_${folderId}`;

  if (!Array.isArray(job.attachments)) return retry(store, entry, "hcp_attachments_unavailable", addressId);
  const photos = job.attachments.map(value => inspectAttachment(value, entry.jobId)).filter(photo => photo.summary.isPhoto);
  if (process.env.HCP_PHOTO_SYNC_DRY_RUN !== "false") {
    await checkHcpDriveFolder(folderId, 10_000);
    const importable = photos.filter(({ url, summary }) => url && summary.key && photoHostAllowed(url)).length;
    return store.update(entry, "dry_run", undefined, `eligible_${importable}_of_${photos.length}_photo_attachments`, addressId);
  }

  const serviceDate = localTimeParts(new Date(completed), process.env.SERVICE_TIME_ZONE || "America/Chicago").date;
  const imported = new Set(entry.imported);
  let failedPhoto = "";
  for (const { url, summary } of photos) {
    if (imported.has(summary.key)) continue;
    if (Date.now() >= deadline) {
      if (failedPhoto) return retry(store, entry, failedPhoto, addressId);
      return store.update(entry, "pending", Date.now() + MINUTE, "", addressId);
    }
    if (!url || !summary.key) {
      failedPhoto = "hcp_photo_link_missing";
      continue;
    }
    try {
      await importHcpPhoto({
        key: summary.key,
        url,
        filename: summary.name || "Housecall-Pro-photo",
        mimeType: summary.mimeType,
        folderId,
        serviceDate,
        saveReservation: store.reserve,
      });
    } catch (error) {
      failedPhoto = error instanceof PhotoImportError ? `photo_import_http_${error.status}` : "photo_import_failed";
      continue;
    }
    imported.add(summary.key);
    entry.imported.push(summary.key);
    await store.update(entry, "pending", Date.now(), "", addressId);
  }

  if (failedPhoto) return retry(store, entry, failedPhoto, addressId);
  if (!entry.recheck) {
    entry.recheck = true;
    entry.attempts = 0;
    return store.update(entry, "recheck", Date.now() + 10 * MINUTE, "", addressId);
  }
  if (entry.imported.length) {
    const batch = await importedHcpPhotoBatch({ keys: entry.imported, folderId, serviceDate });
    const loggedAt = localTimeParts(new Date(), process.env.SERVICE_TIME_ZONE || "America/Chicago");
    const logResult = await appendUploadLogRow({
      timestampISO: loggedAt.iso,
      serviceDate,
      address,
      siteId: folderId,
      addressFolderId: folderId,
      weekFolderName: batch.weekFolderName,
      weekFolderId: batch.weekFolderId,
      driveFileIds: batch.files.map(file => file.id),
      driveLinks: batch.files.map(file => file.link),
      originalFilenames: batch.files.map(file => file.name),
      uploadedBy: "Housecall Pro",
      notes: `Automatically imported from HCP job ${entry.jobId}`,
      customer,
      sourceId: `hcp:${entry.eventId}`,
    });
    if (logResult.route === "corrigo") {
      await buildCorrigoQueue(serviceDate.slice(0, 7));
    }
  }
  return store.update(entry, entry.imported.length ? "imported" : "no_photos", undefined, "", addressId);
}

export async function GET(request: Request) {
  if (process.env.HCP_PHOTO_SYNC_ENABLED !== "true") return new Response(null, { status: 204 });
  if (!authorized(request)) return new Response(null, { status: 401 });
  const apiKey = process.env.HCP_API_KEY?.trim();
  if (!apiKey) return new Response(null, { status: 503 });

  const deadline = Date.now() + 45_000;
  try {
    const store = photoSyncStore();
    const release = await store.claimWorker();
    if (!release) return new Response(null, { status: 204 });
    let processed = 0;
    try {
      for (const entry of await store.dueJobs()) {
        if (Date.now() >= deadline) break;
        try {
          await processJob(store, entry, apiKey, deadline);
          processed += 1;
        } catch {
          await retry(store, entry, "job_processing_failed");
        }
      }
    } finally {
      await release();
    }
    return Response.json({ processed });
  } catch {
    console.error("Housecall Pro photo sync worker could not finish.");
    return new Response(null, { status: 503 });
  }
}
