# Import photos when a Housecall Pro job finishes

A signed `job.completed` webhook queues a job in Firestore. The Vercel worker reads the job's attachments from the Housecall Pro API and copies supported photos to the site's `YYYY-Www` folder in Google Drive. The week uses the job's completion date in `SERVICE_TIME_ZONE` (America/Chicago by default). After the delayed attachment check, it matches the Drive folder ID to `Sites!B:B`, copies the `Client` value from `Sites!F:F` into `UploadsLog!U:U`, and uses that verified customer to route Take5 to Corrigo or Chipotle to the ServiceChannel path. The worker retries failed imports and checks again ten minutes after its first successful pass for photos that appeared late.

## Set up the test site

1. Open the job in the FIELD OPS photo pilot and copy its **Housecall Pro Drive mapping key**. Check it against the intended site. For the Merrell Road test, use the isolated Drive folder checked during the single-photo pilot.
2. Use a Firestore database with access restricted to the automation and its operators. Set the Vercel variables below. The Google service account must be able to read and write documents there and add files in the approved Drive destination. Keep any existing client access to the automation collections disabled.
3. In Firestore, create a document in `hcpPhotoDestinations`. Use the Drive mapping key as the document ID. Add `folderId` as a string and `enabled` as a boolean set to `true`. Each approved property gets one document. The key uses the HCP service address ID when available and the full service address otherwise. A job with an unconfigured or disabled address is recorded as skipped.
4. Deploy the webhook and worker to a Vercel Pro production deployment. The schedule in `vercel.json` calls the worker once per minute. A Preview deployment can be tested by calling the worker directly with its bearer token.

| Vercel variable | Value |
| --- | --- |
| `HCP_API_KEY` | Existing read-only HCP API key |
| `HCP_WEBHOOK_SIGNING_SECRET` | Signing secret issued by HCP for this URL |
| `HCP_LEGACY_ZAPIER_WEBHOOK_URL` | Optional existing Zapier Catch Hook. Valid signed completion events are forwarded once so the old automation remains intact. |
| `HCP_PILOT_PHOTO_HOSTS` | Comma-separated exact HCP attachment hostnames verified in the pilot |
| `GOOGLE_CLIENT_EMAIL` and `GOOGLE_PRIVATE_KEY` | Google service account with access to the Drive folder and Firestore |
| `HCP_SYNC_FIRESTORE_PROJECT` and `HCP_SYNC_FIRESTORE_DATABASE` | Project ID and database ID for the server-side queue, mappings and reservations |
| `CRON_SECRET` | Long random value for the worker's Authorization bearer token |
| `HCP_PHOTO_SYNC_ENABLED` | Set to `true` when the endpoint, credentials and mapping are ready |
| `HCP_PHOTO_SYNC_DRY_RUN` | Start with `true`. Set to `false` and redeploy to allow Drive writes. |

## Connect HCP and test a real completion

1. In HCP open **My Apps → All Apps → Webhooks**. If the existing URL is a Zapier Catch Hook, first save it as `HCP_LEGACY_ZAPIER_WEBHOOK_URL`, deploy, and confirm the value is scoped to the intended environment. Then register the deployed URL ending in `/api/hcp/job-completed`, save the signing secret in Vercel, and select **job.completed**. HCP sends a setup probe when saving the URL. The endpoint acknowledges it without accessing the queue, Drive, or Zapier. Valid completion events are queued and forwarded to the legacy Catch Hook once; relay state is recorded in `hcpLegacyZapierRelays`.
2. Take a few photos on a designated test job and tap **Finish** in HCP. Confirm that the corresponding document in `hcpPhotoSyncJobs` reaches `dry_run` and reports the expected eligible photo count. This checks the live sender signature, payload, HCP address mapping, API attachment list and Drive folder access.
3. Set the dry-run variable to `false` and redeploy. Finish a new test job at the same approved address. Check that all its photos appear in the expected Drive folder. A repeated delivery for the same completion should reuse the queue entry, and a retry should reuse the same Drive file IDs. Check again after the ten-minute attachment recheck.
4. Add a small group of properties after verifying each HCP Drive mapping key and Drive folder. Review job statuses and the Drive destination before adding the rest. Set `enabled` to `false` on a site's mapping to pause that site, or disable the sync in Vercel to pause the whole integration.

`hcpPhotoSyncJobs` records skipped, failed, and completed jobs. Pending states carry `dueAt`. `hcpPhotoSyncFiles` holds the reserved Google Drive file IDs used on retry. `hcpLegacyZapierRelays` prevents repeated HCP deliveries from repeatedly triggering the previous Zap. The webhook covers newly finished jobs. A historical backfill requires a deliberate job list and approved destinations. Add photos before tapping Finish whenever possible. Photos added after the delayed check require a separate import.

[Housecall Pro webhooks](https://help.housecallpro.com/en/articles/5683520-how-to-enable-webhooks) · [Vercel cron configuration](https://vercel.com/docs/cron-jobs) · [Google Drive generated file IDs](https://developers.google.com/workspace/drive/api/guides/create-file)
