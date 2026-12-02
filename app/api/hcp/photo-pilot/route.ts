import { NextResponse } from "next/server";
import { API_JOB_ID, HCP_API, fetchHcpJob, hcpAddressKey, housecallGet, inspectAttachment, jobAddress, numberLabel, object, text } from "@/app/lib/hcpJobs";
import { checkHcpDriveFolder, importHcpPhoto, photoHostAllowed, PhotoImportError } from "@/app/lib/hcpPhotoImport";
import { localTimeParts } from "@/app/lib/photoUploadStorage";
import { requireRouteAdminSecret } from "@/app/lib/routeAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const JOB_NUMBER = /^\d{1,32}(?:-\d{1,12})?$/;
const JOBS_PER_PAGE = 50;

function normalizeAddress(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

async function searchJobs(query: string, page: number, apiKey: string) {
  const number = query.replace(/^#\s*/, "");
  const byNumber = JOB_NUMBER.test(number);
  const addressQuery = normalizeAddress(query);
  const url = new URL("/jobs", HCP_API);
  url.searchParams.set("page", String(page));
  url.searchParams.set("page_size", String(JOBS_PER_PAGE));
  url.searchParams.set("sort_by", "updated_at");
  url.searchParams.set("sort_direction", "desc");
  const response = await housecallGet(url, apiKey);
  if (!response.ok) {
    await response.body?.cancel();
    return json({ message: "Housecall Pro rejected the job search.", hcpStatus: response.status }, 502);
  }
  const data = object(await response.json());
  if (!Array.isArray(data.jobs)) {
    return json({ message: "Housecall Pro returned an unexpected job list." }, 502);
  }

  const matches = data.jobs.map(object).filter(job => API_JOB_ID.test(text(job.id))).flatMap(job => {
    const jobNumber = numberLabel(job.job_number) || numberLabel(job.lead_number);
    const invoiceNumber = numberLabel(job.invoice_number);
    const address = jobAddress(job);
    const matchBy = byNumber
      ? jobNumber === number ? "job" : invoiceNumber === number ? "invoice" : null
      : normalizeAddress(address).includes(addressQuery) ? "address" : null;
    if (!matchBy) return [];
    return [{
      jobId: text(job.id),
      jobNumber,
      invoiceNumber,
      matchBy,
      address,
      workStatus: text(job.work_status),
      serviceTime: text(object(job.work_timestamps).completed_at) || text(object(job.schedule).scheduled_start),
    }];
  }).sort((left, right) => Number(right.matchBy === "job") - Number(left.matchBy === "job"));

  const totalPages = Number(data.total_pages);
  const hasMore = data.total_pages == null ? data.jobs.length === JOBS_PER_PAGE : page < totalPages;
  return json({ matches, nextPage: hasMore ? page + 1 : null, byNumber });
}

async function probePhoto(url: URL, isPhoto: boolean) {
  if (!photoHostAllowed(url)) return { status: "host_not_configured" };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      redirect: "manual",
      headers: { Range: "bytes=0-0" },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { status: "download_rejected", httpStatus: response.status };
    }
    const contentType = response.headers.get("content-type")?.split(";")[0] ?? "";
    const reader = response.body.getReader();
    const { value } = await reader.read();
    controller.abort();
    const supportedType = contentType.startsWith("image/") || (isPhoto && contentType === "application/octet-stream");
    return {
      status: value?.length && supportedType ? "photo_response_verified" : "unexpected_download",
      httpStatus: response.status,
      contentType,
    };
  } catch {
    return { status: "download_failed" };
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

function json(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function driveErrorResponse(error: unknown) {
  if (error instanceof PhotoImportError) return json({ message: error.message }, error.status);
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Missing or invalid Google service account credentials")) {
    return json({ message: "Configure the existing Google service account credentials on this Mac." }, 503);
  }
  return json({ message: "Could not complete the Drive request. Check the local Google credentials and folder permissions, then retry." }, 502);
}

export async function POST(request: Request) {
  try {
    requireRouteAdminSecret(request.headers.get("x-fieldops-route-admin-secret") ?? "");
  } catch (error) {
    const invalid = error instanceof Error && error.message === "Invalid owner password.";
    return json({ message: invalid ? "Invalid owner password." : "The owner password is not configured." }, invalid ? 401 : 503);
  }

  const apiKey = process.env.HCP_API_KEY?.trim();
  if (!apiKey) return json({ message: "HCP_API_KEY is not configured." }, 503);

  const body = object(await request.json().catch(() => null));
  const jobId = text(body.jobId);
  const attachmentIndex = body.attachmentIndex;
  const importing = body.action === "import";
  const checkingFolder = body.action === "driveFolder";
  if (attachmentIndex !== undefined && (
    typeof attachmentIndex !== "number" || !Number.isSafeInteger(attachmentIndex) || attachmentIndex < 0
  )) {
    return json({ message: "attachmentIndex must be a nonnegative integer." }, 400);
  }
  if ((importing || checkingFolder) && process.env.NODE_ENV !== "development") {
    return json({ message: "The Drive import pilot runs on the local development server." }, 403);
  }
  if (checkingFolder) {
    try {
      return json({ destination: await checkHcpDriveFolder(text(body.folderId)) });
    } catch (error) {
      return driveErrorResponse(error);
    }
  }
  if (importing && (attachmentIndex === undefined || !API_JOB_ID.test(jobId))) {
    return json({ message: "Select a Housecall Pro photo to import." }, 400);
  }

  try {
    if (!API_JOB_ID.test(jobId)) {
      const page = body.page ?? 1;
      if (attachmentIndex !== undefined || jobId.length > 160 || jobId.startsWith("job_") ||
        (!JOB_NUMBER.test(jobId.replace(/^#\s*/, "")) && normalizeAddress(jobId).length < 3) ||
        typeof page !== "number" ||
        !Number.isSafeInteger(page) || page < 1) {
        return json({ message: "Enter a Housecall Pro job number, service address, or full API job ID." }, 400);
      }
      return await searchJobs(jobId, page, apiKey);
    }

    const { job, status } = await fetchHcpJob(jobId, apiKey);
    if (!job) {
      if (status >= 200 && status < 300) return json({ message: "Housecall Pro returned an unexpected job response." }, 502);
      return json({ message: "Housecall Pro rejected the job lookup.", hcpStatus: status }, 502);
    }

    const attachments = Array.isArray(job.attachments)
      ? job.attachments.map(attachment => inspectAttachment(attachment, jobId))
      : null;
    const selected = attachmentIndex === undefined ? undefined : attachments?.[attachmentIndex];
    const completedAt = text(object(job.work_timestamps).completed_at);
    if (importing) {
      if (!selected?.url || !selected.summary.isPhoto || !selected.summary.key ||
        selected.summary.key !== body.attachmentKey) {
        return json({ message: "The selected photo changed. Check the job again before importing." }, 409);
      }
      const folderId = text(body.folderId);
      const serviceDate = text(body.serviceDate);
      if (!folderId || !/^20\d{2}-\d{2}-\d{2}$/.test(serviceDate) ||
        !Number.isFinite(Date.parse(serviceDate)) || new Date(serviceDate).toISOString().slice(0, 10) !== serviceDate) {
        return json({ message: "Enter a Drive folder ID and a valid service date." }, 400);
      }
      try {
        const saved = await importHcpPhoto({
          key: selected.summary.key,
          url: selected.url,
          filename: selected.summary.name || "Housecall-Pro-photo",
          mimeType: selected.summary.mimeType,
          folderId,
          serviceDate,
        });
        return json({ imported: { ...saved, serviceDate } });
      } catch (error) {
        return driveErrorResponse(error);
      }
    }
    return json({
      jobId,
      workStatus: text(job.work_status),
      completedAt,
      serviceDate: Number.isFinite(Date.parse(completedAt))
        ? localTimeParts(new Date(completedAt), process.env.SERVICE_TIME_ZONE || "America/Chicago").date
        : "",
      address: jobAddress(job),
      hcpAddressKey: hcpAddressKey(job),
      attachmentCount: attachments?.length ?? null,
      attachments: attachments?.map(({ summary }, index) => ({ index, ...summary })) ?? null,
      probe: attachmentIndex === undefined
        ? null
        : selected?.url
          ? await probePhoto(selected.url, selected.summary.isPhoto)
          : { status: "no_download_link" },
    });
  } catch {
    return json({ message: "Could not read the Housecall Pro job. Check the API key and try again." }, 502);
  }
}
