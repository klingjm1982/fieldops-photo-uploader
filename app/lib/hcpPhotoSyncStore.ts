import { google, type firestore_v1 } from "googleapis";
import { readServiceAccount } from "@/app/lib/googleServiceAccount";

type Fields = NonNullable<firestore_v1.Schema$Document["fields"]>;
const JOBS = "hcpPhotoSyncJobs";
const RESERVATIONS = "hcpPhotoSyncFiles";

function hasStatus(error: unknown, status: number) {
  return typeof error === "object" && error !== null && "code" in error && Number(error.code) === status;
}

function stringField(fields: Fields | null | undefined, field: string) {
  return fields?.[field]?.stringValue ?? "";
}

const timestamp = (time: number) => ({ timestampValue: new Date(time).toISOString() });
const string = (value: string) => ({ stringValue: value });
const integer = (value: number) => ({ integerValue: String(value) });

export type SyncJob = {
  name: string;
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
      return rows.flatMap(({ document }): SyncJob[] => {
        if (!document?.name) return [];
        const fields = document.fields ?? {};
        return [{
          name: document.name,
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
      return config?.fields?.enabled?.booleanValue === true && /^[a-zA-Z0-9_-]{10,150}$/.test(folderId)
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
