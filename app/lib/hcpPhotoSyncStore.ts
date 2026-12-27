import { google, type firestore_v1 } from "googleapis";
import { createHash } from "node:crypto";
import { readServiceAccount } from "@/app/lib/googleServiceAccount";

type Fields = NonNullable<firestore_v1.Schema$Document["fields"]>;
const JOBS = "hcpPhotoSyncJobs";
const RESERVATIONS = "hcpPhotoSyncFiles";
const LEGACY_RELAYS = "hcpLegacyZapierRelays";

function hasStatus(error: unknown, status: number) {
  return typeof error === "object" && error !== null && "code" in error && Number(error.code) === status;
}

function stringField(fields: Fields | null | undefined, field: string) {
  return fields?.[field]?.stringValue ?? "";
}

const timestamp = (time: number) => ({ timestampValue: new Date(time).toISOString() });
const string = (value: string) => ({ stringValue: value });
const integer = (value: number) => ({ integerValue: String(value) });

function integerField(fields: Fields | null | undefined, field: string) {
  return Number(fields?.[field]?.integerValue ?? 0);
}

export type SyncJob = {
  name: string;
  eventId: string;
  jobId: string;
  completedAt: string;
  imported: string[];
  attempts: number;
  recheck: boolean;
};

export function photoSyncStore() {
  const project = process.env.HCP_SYNC_FIRESTORE_PROJECT?.trim();
  const database = process.env.HCP_SYNC_FIRESTORE_DATABASE?.trim();
  if (!project || !database) throw new Error("Photo sync Firestore is not configured.");
  const { clientEmail, privateKey } = readServiceAccount();
  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/datastore"],
  });
  const documents = google.firestore({ version: "v1", auth, timeout: 8_000 }).projects.databases.documents;
  const parent = `projects/${project}/databases/${database}/documents`;

  async function get(name: string) {
    try {
      return (await documents.get({ name })).data;
    } catch (error) {
      if (hasStatus(error, 404)) return null;
      throw error;
    }
  }

  async function create(collectionId: string, documentId: string, fields: Fields) {
    try {
      return (await documents.createDocument({ parent, collectionId, documentId, requestBody: { fields } })).data;
    } catch (error) {
      if (hasStatus(error, 409)) return null;
      throw error;
    }
  }

  async function patch(name: string, fields: Fields, paths = Object.keys(fields), updateTime?: string) {
    return (await documents.patch({
      name,
      "updateMask.fieldPaths": paths,
      ...(updateTime ? { "currentDocument.updateTime": updateTime } : { "currentDocument.exists": true }),
      requestBody: { fields },
    })).data;
  }

  return {
    async enqueue(eventId: string, jobId: string, completedAt: string) {
      return Boolean(await create(JOBS, eventId, {
        jobId: string(jobId), completedAt: string(completedAt), status: string("pending"),
        dueAt: timestamp(Date.now()),
      }));
    },

    async claimLegacyRelay(eventId: string) {
      const name = `${parent}/${LEGACY_RELAYS}/${eventId}`;
      const now = Date.now();
      const leaseUntil = now + 30_000;
      let relay = await get(name);
      if (stringField(relay?.fields, "status") === "sent") return null;
      if (Date.parse(relay?.fields?.leaseUntil?.timestampValue ?? "") > now) return null;

      if (!relay) {
        relay = await create(LEGACY_RELAYS, eventId, {
          status: string("forwarding"), attempts: integer(1), leaseUntil: timestamp(leaseUntil),
          updatedAt: timestamp(now),
        });
      } else if (relay.updateTime) {
        try {
          relay = await patch(name, {
            status: string("forwarding"), attempts: integer(integerField(relay.fields, "attempts") + 1),
            leaseUntil: timestamp(leaseUntil), updatedAt: timestamp(now),
          }, ["status", "attempts", "leaseUntil", "updatedAt"], relay.updateTime);
        } catch (error) {
          if (hasStatus(error, 409) || hasStatus(error, 412)) return null;
          throw error;
        }
      }
      if (!relay?.updateTime) return null;
      const claimedAt = relay.updateTime;
      return {
        async sent() {
          await patch(name, {
            status: string("sent"), forwardedAt: timestamp(Date.now()), leaseUntil: timestamp(Date.now()),
            lastError: string(""), updatedAt: timestamp(Date.now()),
          }, ["status", "forwardedAt", "leaseUntil", "lastError", "updatedAt"], claimedAt);
        },
        async failed(reason: string) {
          await patch(name, {
            status: string("failed"), leaseUntil: timestamp(Date.now()), lastError: string(reason.slice(0, 300)),
            updatedAt: timestamp(Date.now()),
          }, ["status", "leaseUntil", "lastError", "updatedAt"], claimedAt);
        },
      };
    },

    async claimWorker() {
      // Longer than the function timeout so a restarted worker cannot overlap Drive writes.
      const name = `${parent}/hcpPhotoSyncControl/worker`;
      const expiry = { expiresAt: timestamp(Date.now() + 180_000) };
      const existing = await get(name);
      const updateTime = existing?.updateTime;
      let lease: firestore_v1.Schema$Document | null;
      if (!existing) {
        lease = await create("hcpPhotoSyncControl", "worker", expiry);
      } else if (updateTime && Date.parse(existing.fields?.expiresAt?.timestampValue ?? "") <= Date.now()) {
        try {
          lease = await patch(name, expiry, ["expiresAt"], updateTime);
        } catch (error) {
          if (hasStatus(error, 409) || hasStatus(error, 412)) return null;
          throw error;
        }
      } else {
        return null;
      }
      if (!lease?.updateTime) return null;
      const claimedAt = lease.updateTime;
      return () => patch(name, { expiresAt: timestamp(Date.now()) }, ["expiresAt"], claimedAt);
    },

    async dueJobs() {
      const response = await documents.runQuery({
        parent,
        requestBody: { structuredQuery: {
          from: [{ collectionId: JOBS }],
          where: { fieldFilter: { field: { fieldPath: "dueAt" }, op: "LESS_THAN_OR_EQUAL", value: timestamp(Date.now()) } },
          orderBy: [{ field: { fieldPath: "dueAt" }, direction: "ASCENDING" }],
          limit: 8,
        } },
      });
      // The REST endpoint returns an array. The generated client type describes one row.
      if (!Array.isArray(response.data)) throw new Error("Unexpected Firestore queue response.");
      const rows: firestore_v1.Schema$RunQueryResponse[] = response.data;
      // One-time, December-only recovery of jobs skipped by the old mandatory address-key rule.
      // The worker already holds the normal lease; these entries use the same file reservations
      // and completion-event source IDs as all other jobs.
      const recoveryStart = Date.parse("2026-12-01T06:00:00Z");
      const recoveryEnd = Date.parse("2027-01-01T06:00:00Z");
      if (rows.length < 8 && Date.now() < recoveryEnd) {
        const marker = "hcpAddressRecovery202612";
        const markerName = `${parent}/hcpPhotoSyncControl/${marker}`;
        try {
          if (!(await get(markerName))) {
            const recovery = await documents.runQuery({
              parent,
              requestBody: { structuredQuery: {
                from: [{ collectionId: JOBS }],
                where: { fieldFilter: { field: { fieldPath: "reason" }, op: "EQUAL",
                  value: string("no_hcp_service_address_key") } },
                limit: 100,
              } },
            });
            if (Array.isArray(recovery.data)) {
              const alreadyDue = new Set(rows.map(row => row.document?.name));
              const candidates = (recovery.data as firestore_v1.Schema$RunQueryResponse[]).filter(({ document }) => {
                const completed = Date.parse(stringField(document?.fields, "completedAt"));
                return Boolean(document?.name) && !alreadyDue.has(document?.name) &&
                  stringField(document?.fields, "status") === "skipped" &&
                  !document?.fields?.dueAt && completed >= recoveryStart && completed < recoveryEnd;
              });
              rows.push(...candidates.slice(0, 8 - rows.length));
              if (candidates.length === 0 && recovery.data.length < 100) {
                await create("hcpPhotoSyncControl", marker, { finishedAt: timestamp(Date.now()) });
              }
            }
          }
        } catch {
          // Never interrupt the ordinary photo-sync queue if recovery metadata is unavailable.
          console.warn("December HCP address-key recovery scan could not finish.");
        }
      }
      // Targeted December audit: retry only the verified Aledo event and the two
      // no-photo completion events once, in case photos were attached later.
      // Exact event IDs, job IDs, completed timestamps and terminal states are checked.
      const auditCutoff = Date.parse("2026-12-23T21:22:00Z");
      if (rows.length < 8 && Date.now() >= auditCutoff && Date.now() < recoveryEnd) {
        const marker = "hcpAuditRetry20261223";
        const markerName = `${parent}/hcpPhotoSyncControl/${marker}`;
        const audit = [
          { id: "9fbe254b5b2f651365d97c4e9d15bbd304c9f031c226432dcd913c308be02bba",
            jobId: "job_15b6caca060e4095ac3fc1ec84460e2d", completedAt: "2026-12-22T18:27:30.000Z", status: "skipped", reason: "sites_address_incomplete" },
          { id: "727b3d066c4354d499d527209c8addf02bd1404efe2193dde733f24f358d9c61",
            jobId: "job_8e914c7560df453eb20aa8e1c00239c4", completedAt: "2026-12-17T22:41:02.000Z", status: "no_photos", reason: "" },
          { id: "a885c754e84fff41add82b2d29a7e278cf4b9f434d9dd8f1728268f7d7616ea3",
            jobId: "job_3b44cc2d436b40bfa7704f394fa620d0", completedAt: "2026-12-16T18:07:20.000Z", status: "no_photos", reason: "" },
        ];
        try {
          if (!(await get(markerName))) {
            const docs = await Promise.all(audit.map(({ id }) => get(`${parent}/${JOBS}/${id}`)));
            const alreadyDue = new Set(rows.map(row => row.document?.name));
            const candidates = docs.flatMap((document, i) => {
              const target = audit[i];
              const updatedAt = Date.parse(document?.fields?.updatedAt?.timestampValue ?? "");
              if (!document?.name || alreadyDue.has(document.name) || document.fields?.dueAt ||
                stringField(document.fields, "jobId") !== target.jobId ||
                stringField(document.fields, "completedAt") !== target.completedAt ||
                stringField(document.fields, "status") !== target.status ||
                stringField(document.fields, "reason") !== target.reason ||
                !(updatedAt < auditCutoff)) return [];
              return [{ document }];
            });
            rows.push(...candidates.slice(0, 8 - rows.length));
            if (candidates.length === 0) {
              await create("hcpPhotoSyncControl", marker, { finishedAt: timestamp(Date.now()) });
            }
          }
        } catch {
          console.warn("December targeted HCP audit recovery could not finish.");
        }
      }
      return rows.flatMap(({ document }): SyncJob[] => {
        if (!document?.name) return [];
        const fields = document.fields ?? {};
        return [{
          name: document.name,
          eventId: document.name.split("/").pop() ?? "",
          jobId: stringField(fields, "jobId"),
          completedAt: stringField(fields, "completedAt"),
          imported: (fields.imported?.arrayValue?.values ?? []).flatMap(value => value.stringValue ? [value.stringValue] : []),
          attempts: Number(fields.attempts?.integerValue ?? 0),
          recheck: fields.recheck?.booleanValue === true,
        }];
      });
    },

    async destination(addressId: string) {
      if (!/^[a-zA-Z0-9_-]{1,160}$/.test(addressId)) return "";
      const config = await get(`${parent}/hcpPhotoDestinations/${addressId}`);
      const folderId = stringField(config?.fields, "folderId");
      if (!config) return null;
      return config.fields?.enabled?.booleanValue === true && /^[a-zA-Z0-9_-]{10,150}$/.test(folderId)
        ? folderId
        : "";
    },

    async update(job: SyncJob, status: string, dueAt?: number, reason = "", addressId = "") {
      const fields: Fields = {
        status: string(status), reason: string(reason), addressId: string(addressId), attempts: integer(job.attempts),
        imported: { arrayValue: { values: job.imported.map(string) } },
        recheck: { booleanValue: job.recheck },
        updatedAt: timestamp(Date.now()),
        ...(dueAt === undefined ? {} : { dueAt: timestamp(dueAt) }),
      };
      await patch(job.name, fields, [...Object.keys(fields).filter(field => field !== "dueAt"), "dueAt"]);
    },

    async claimUploadLog(folderId: string, date: string) {
      const key = createHash("sha256").update(JSON.stringify([folderId, date])).digest("hex");
      const name = `${parent}/photoUploadLogLocks/${key}`;
      const fields = { expiresAt: timestamp(Date.now() + 180_000) };
      const existing = await get(name);
      let lease: firestore_v1.Schema$Document | null;
      if (!existing) {
        lease = await create("photoUploadLogLocks", key, fields);
      } else if (existing.updateTime && Date.parse(existing.fields?.expiresAt?.timestampValue ?? "") <= Date.now()) {
        try {
          lease = await patch(name, fields, ["expiresAt"], existing.updateTime);
        } catch (error) {
          if (hasStatus(error, 409) || hasStatus(error, 412)) return null;
          throw error;
        }
      } else return null;
      if (!lease?.updateTime) return null;
      const claimedAt = lease.updateTime;
      return () => patch(name, { expiresAt: timestamp(Date.now()) }, ["expiresAt"], claimedAt);
    },

    async readReservation(key: string) {
      const result = await get(`${parent}/${RESERVATIONS}/${key}`);
      const fileId = stringField(result?.fields, "fileId");
      return fileId ? { fileId, folderId: stringField(result?.fields, "folderId"),
        serviceDate: stringField(result?.fields, "serviceDate") } : null;
    },

    async reserve(key: string, folderId: string, serviceDate: string, getFileId: () => Promise<string>) {
      const name = `${parent}/${RESERVATIONS}/${key}`;
      const result = await get(name) ?? await create(RESERVATIONS, key, {
        fileId: string(await getFileId()), folderId: string(folderId), serviceDate: string(serviceDate),
      }) ?? await get(name);
      const fileId = stringField(result?.fields, "fileId");
      if (!fileId) throw new Error("Photo file reservation could not be read.");
      return { fileId, folderId: stringField(result?.fields, "folderId"), serviceDate: stringField(result?.fields, "serviceDate") };
    },
  };
}
