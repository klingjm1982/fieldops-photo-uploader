"use client";

import { useState, type FormEvent } from "react";

type PilotResult = {
  jobId: string;
  address: string;
  hcpAddressKey?: string;
  serviceDate: string;
  workStatus: string;
  attachmentCount: number | null;
  attachments: Array<{
    index: number;
    name: string;
    mimeType: string;
    isPhoto: boolean;
    key: string;
    downloadHost: string | null;
    fields: string[];
  }> | null;
  probe: { status: string; httpStatus?: number; contentType?: string } | null;
};

type DriveDestination = { id: string; name: string; link: string };
type DriveImport = { fileId: string; fileLink: string; weekFolderName: string; alreadyImported: boolean };
type AttachmentFeedback = { attachmentIndex: number; message: string; saved?: DriveImport };

type SearchResult = {
  matches: Array<{
    jobId: string;
    jobNumber: string;
    invoiceNumber: string;
    matchBy: "job" | "invoice" | "address";
    address: string;
    workStatus: string;
    serviceTime: string;
  }>;
  nextPage: number | null;
  byNumber: boolean;
};

const probeLabels: Record<string, string> = {
  photo_response_verified: "Housecall Pro returned photo bytes.",
  host_not_configured: "Add the hostname shown above to HCP_PILOT_PHOTO_HOSTS and restart the local server or redeploy the preview.",
  download_rejected: "The attachment server rejected the download request.",
  unexpected_download: "The attachment server did not return a photo response.",
  download_failed: "The photo download failed or timed out.",
  no_download_link: "Housecall Pro did not return a usable download link.",
};

export default function HcpPhotoPilot() {
  const [password, setPassword] = useState("");
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<PilotResult | null>(null);
  const [search, setSearch] = useState<SearchResult | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [verification, setVerification] = useState<AttachmentFeedback | null>(null);
  const [folderId, setFolderId] = useState("");
  const [destination, setDestination] = useState<DriveDestination | null>(null);
  const [destinationError, setDestinationError] = useState("");
  const [serviceDate, setServiceDate] = useState("");

  async function requestPilot(body: object) {
    const response = await fetch("/api/hcp/photo-pilot", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-fieldops-route-admin-secret": password },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) {
      const message = result.message || "Could not complete the request.";
      throw new Error(result.hcpStatus ? message + " HCP status " + result.hcpStatus + "." : message);
    }
    return result;
  }

  async function inspectJob(jobId: string, options: {
    attachmentIndex?: number;
    page?: number;
    action?: "import";
    attachmentKey?: string;
    folderId?: string;
    serviceDate?: string;
  } = {}) {
    const { attachmentIndex } = options;
    setPending(true);
    setError("");
    const progress = options.action === "import" ? "Saving photo to Drive…" : "Checking download…";
    setVerification(attachmentIndex === undefined ? null : { attachmentIndex, message: progress });
    try {
      const body = await requestPilot({ jobId, ...options });
      if (attachmentIndex !== undefined) {
        if (options.action === "import") {
          const saved: DriveImport | undefined = body.imported;
          if (!saved) throw new Error("The server did not return a Drive import result.");
          const message = saved.alreadyImported
            ? "Already imported. Reused the same Drive file."
            : "Photo saved to Drive.";
          setVerification({ attachmentIndex, message, saved });
          return;
        }
        const probe: PilotResult["probe"] = body.probe;
        if (!probe) throw new Error("The server did not return a download result.");
        const status = probeLabels[probe.status] || "The server returned an unknown download result.";
        setVerification({
          attachmentIndex,
          message: probe.httpStatus ? `${status} HTTP ${probe.httpStatus}.` : status,
        });
      } else if (Array.isArray(body.matches)) {
        setSearch(body);
        setResult(null);
      } else {
        setSearch(null);
        setResult(body);
        setDestinationError("");
        setServiceDate(body.serviceDate || "");
      }
    } catch (problem) {
      const message = problem instanceof Error ? problem.message : "Could not complete the check.";
      if (attachmentIndex === undefined) {
        setResult(null);
        setError(message);
      } else {
        setVerification({ attachmentIndex, message });
      }
    } finally {
      setPending(false);
    }
  }

  async function checkDriveFolder() {
    setPending(true);
    setDestination(null);
    setDestinationError("");
    try {
      const body = await requestPilot({ action: "driveFolder", folderId });
      setDestination(body.destination);
    } catch (problem) {
      setDestinationError(problem instanceof Error ? problem.message : "Could not check the Google Drive folder.");
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setResult(null);
    setSearch(null);
    void inspectJob(query);
  }

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-5 py-10">
      <h1 className="text-2xl font-bold">Housecall Pro photo pilot</h1>
      <p>Check whether a completed Housecall Pro job exposes its crew photos to FIELD OPS.</p>
      <form onSubmit={submit} className="grid max-w-md gap-4">
        <label className="grid gap-1">
          FIELD OPS owner password
          <input className="rounded border px-3 py-2" type="password" autoComplete="current-password"
            value={password} onChange={(event) => {
              setPassword(event.target.value);
              setResult(null);
              setSearch(null);
              setError("");
              setDestination(null);
            }}
            disabled={pending} required />
        </label>
        <label className="grid gap-1">
          Housecall Pro job number or service address
          <input className="rounded border px-3 py-2" placeholder="Job # or street address" value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setResult(null);
              setSearch(null);
              setError("");
            }}
            disabled={pending} required />
        </label>
        <button className="w-fit rounded bg-green-800 px-4 py-2 font-semibold text-white disabled:opacity-50"
          type="submit" disabled={pending}>
          {pending && !verification ? "Checking…" : "Check job"}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {search && (
        <section className="space-y-3" aria-label="Housecall Pro job matches">
          <h2 className="text-lg font-semibold">Job matches</h2>
          {search.matches.length === 0 && (
            <p role="status">
              No matches on this page.{search.byNumber ? " You can also search by service address." : ""}
            </p>
          )}
          {search.matches.map((job) => (
            <div key={job.jobId} className="flex flex-wrap items-center justify-between gap-3 rounded border p-3">
              <div>
                <p>{job.address || "Service address unavailable"}</p>
                {job.jobNumber && <p>Job #{job.jobNumber}</p>}
                {job.matchBy === "invoice" && <p>Invoice #{job.invoiceNumber} matched. Confirm the address and status.</p>}
                {job.workStatus && <p>{job.workStatus}</p>}
                {job.serviceTime && <p>{new Date(job.serviceTime).toLocaleString()}</p>}
              </div>
              <button type="button" className="rounded border px-3 py-2 disabled:opacity-50"
                disabled={pending} onClick={() => void inspectJob(job.jobId)}>
                Check photos
              </button>
            </div>
          ))}
          {search.nextPage !== null && (
            <button type="button" className="rounded border px-3 py-2 disabled:opacity-50"
              disabled={pending} onClick={() => void inspectJob(query, { page: search.nextPage ?? 1 })}>
              Search older jobs
            </button>
          )}
        </section>
      )}
      {result && (
        <section className="space-y-3" aria-label="Job attachments">
          <h2 className="text-lg font-semibold">{result.address || "Job attachments"}</h2>
          {result.workStatus && <p>{result.workStatus}</p>}
          {result.hcpAddressKey && <p className="break-all text-sm">Housecall Pro Drive mapping key {result.hcpAddressKey}</p>}
          <p>{result.attachmentCount === null
            ? "The expanded attachment list was missing from Housecall Pro’s response."
            : `${result.attachmentCount} attachment(s)`}</p>
          {process.env.NODE_ENV === "development" && result.attachments?.some(photo => photo.isPhoto && photo.downloadHost) && (
            <fieldset className="grid max-w-lg gap-3 rounded border p-3" disabled={pending}>
              <legend className="font-semibold">Drive destination</legend>
              <label className="grid gap-1">
                Google Drive folder ID
                <input className="rounded border px-3 py-2" value={folderId}
                  onChange={event => {
                    setFolderId(event.target.value);
                    setDestination(null);
                    setDestinationError("");
                  }} />
              </label>
              {!destination && (
                <button type="button" className="w-fit rounded border px-3 py-2"
                  disabled={pending || !folderId.trim()} onClick={() => void checkDriveFolder()}>
                  Check Drive folder
                </button>
              )}
              {destinationError && <p role="alert">{destinationError}</p>}
              {destination && (
                <a className="underline" href={destination.link} target="_blank" rel="noreferrer">
                  Confirm folder in Drive: {destination.name}
                </a>
              )}
              <label className="grid gap-1">
                Service date
                <input className="rounded border px-3 py-2" type="date" value={serviceDate}
                  onChange={event => setServiceDate(event.target.value)} />
              </label>
            </fieldset>
          )}
          {result.attachments?.map((attachment) => (
            <div key={attachment.index} className="flex flex-wrap items-center justify-between gap-3 rounded border p-3">
              <div className="min-w-0 break-words">
                <p>{attachment.name || `Attachment ${attachment.index + 1}`}</p>
                <p className="text-sm">{attachment.downloadHost || "No download link returned"}</p>
              </div>
              {attachment.downloadHost && (
                <button type="button" className="rounded border px-3 py-2 disabled:opacity-50"
                  disabled={pending} onClick={() => void inspectJob(result.jobId, { attachmentIndex: attachment.index })}>
                  Verify download
                </button>
              )}
              {destination && attachment.downloadHost && attachment.isPhoto && attachment.key && (
                <button type="button" className="rounded border px-3 py-2 disabled:opacity-50"
                  disabled={pending || !serviceDate}
                  onClick={() => void inspectJob(result.jobId, {
                    action: "import",
                    attachmentIndex: attachment.index,
                    attachmentKey: attachment.key,
                    folderId: destination.id,
                    serviceDate,
                  })}>
                  Import to Drive
                </button>
              )}
              <p className="w-full text-sm empty:hidden" role="status">
                {verification?.attachmentIndex === attachment.index ? verification.message : ""}
              </p>
              {verification?.attachmentIndex === attachment.index && verification.saved && (
                <a className="text-sm underline" href={verification.saved.fileLink} target="_blank" rel="noreferrer">
                  Open Drive file in {verification.saved.weekFolderName}
                </a>
              )}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
