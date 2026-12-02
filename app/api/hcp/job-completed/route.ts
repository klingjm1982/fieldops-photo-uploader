import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { API_JOB_ID, object, text } from "@/app/lib/hcpJobs";
import { photoSyncStore } from "@/app/lib/hcpPhotoSyncStore";

export const runtime = "nodejs";

function signatureValid(headers: Headers, raw: Uint8Array, secret: string) {
  const stamp = headers.get("Api-Timestamp") ?? "";
  const signature = (headers.get("Api-Signature") ?? "").replace(/^sha256=/i, "");
  const epoch = /^\d{10}$/.test(stamp) ? Number(stamp) * 1000
    : /^\d{13}$/.test(stamp) ? Number(stamp)
    : Date.parse(stamp);
  if (!Number.isFinite(epoch) || Math.abs(Date.now() - epoch) > 5 * 60_000) return false;
  const received = /^[a-f\d]{64}$/i.test(signature) ? Buffer.from(signature, "hex")
    : /^[a-z\d+/]{43}=$/i.test(signature) ? Buffer.from(signature, "base64")
    : null;
  if (!received) return false;
  const expected = createHmac("sha256", secret).update(stamp).update(".").update(raw).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function legacyZapierHook() {
  const value = process.env.HCP_LEGACY_ZAPIER_WEBHOOK_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "hooks.zapier.com" || !url.pathname.startsWith("/hooks/catch/")) {
      throw new Error("HCP_LEGACY_ZAPIER_WEBHOOK_URL must be a Zapier Catch Hook URL.");
    }
    return url;
  } catch {
    console.error("HCP_LEGACY_ZAPIER_WEBHOOK_URL is invalid; skipping the optional legacy relay.");
    return null;
  }
}

async function forwardToLegacyZapier(url: URL, bytes: Uint8Array) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: Buffer.from(bytes),
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`Zapier returned HTTP ${response.status}.`);
}

export async function POST(request: Request) {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > 1_000_000) return new Response(null, { status: 413 });
  let event: Record<string, unknown>;
  try {
    event = object(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return new Response(null, { status: 400 });
  }
  // Housecall Pro sends this single-field probe while saving a webhook URL.
  // Acknowledging it never reaches the job queue or the Google APIs.
  if (event.foo === "bar" && Object.keys(event).length === 1) return Response.json({ ok: true });

  const secret = process.env.HCP_WEBHOOK_SIGNING_SECRET?.trim();
  if (process.env.HCP_PHOTO_SYNC_ENABLED !== "true" || !secret) return new Response(null, { status: 503 });
  if (!signatureValid(request.headers, bytes, secret)) return new Response(null, { status: 401 });
  if (event.event !== "job.completed") return new Response(null, { status: 204 });
  const job = object(event.job);
  const jobId = text(job.id);
  if (!API_JOB_ID.test(jobId)) return new Response(null, { status: 400 });
  const completed = Date.parse(text(object(job.work_timestamps).completed_at));
  const completedAt = Number.isFinite(completed) ? new Date(completed).toISOString() : "";
  const eventId = createHash("sha256").update(completedAt ? JSON.stringify([jobId, completedAt]) : bytes).digest("hex");
  try {
    const store = photoSyncStore();
    const queued = await store.enqueue(eventId, jobId, completedAt);
    const hook = legacyZapierHook();
    const relay = hook ? await store.claimLegacyRelay(eventId) : null;
    if (hook && relay) {
      try {
        await forwardToLegacyZapier(hook, bytes);
        await relay.sent();
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Zapier forwarding failed.";
        await relay.failed(reason);
        console.error("Housecall Pro completion could not be forwarded to the legacy Zapier hook.", { jobId, reason });
      }
    }
    return Response.json({ queued, legacyForwarded: Boolean(relay) }, { status: queued ? 202 : 200 });
  } catch {
    console.error("Housecall Pro completion could not be queued.", { jobId });
    return new Response(null, { status: 503 });
  }
}
