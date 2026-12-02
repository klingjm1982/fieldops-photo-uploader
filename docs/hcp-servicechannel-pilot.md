# FIELD OPS photo integration pilot

Run the Housecall Pro lookup and download checks on a Vercel Preview deployment or locally. The pilot checks one HCP job at a time and keeps signed photo URLs on the server. The single-photo Drive import is available in local development.

## Housecall Pro setup

1. In Housecall Pro, sign in as an administrator. Open **My Apps → All Apps → API Key Management** and generate a **Read-only** key named `FIELD OPS Photo Pilot`.
2. In the uploader's Vercel project, go to **Settings → Environment Variables**. Add `HCP_API_KEY` to the pilot's **Preview** environment and make sure that preview also has the existing `FIELDOPS_ROUTE_ADMIN_SECRET`. Redeploy the pilot preview after changing its environment variables. For local development, put the same variables in the ignored `.env.local`.
3. Pick one completed job with at least one photo uploaded through the HCP mobile app.
4. Open `/hcp-photo-pilot` on the preview or locally. Enter the FIELD OPS owner password and the number shown next to **Job #** in Housecall Pro, then select **Check job**. Confirm the service address and date on the matching result before choosing **Check photos**. Housecall Pro can use different numbers for jobs and invoices. If the job number is absent from the API response or the search returns no matches, search by street address or select **Search older jobs**. The pilot also accepts a full API ID beginning with `job_`.
5. Compare the address and attachment list with the HCP job. A zero count means HCP returned an empty list. If the list is missing, check the expanded API response.
6. Check the photo's displayed download hostname. Once you confirm it belongs to HCP attachment storage, add that exact hostname to `HCP_PILOT_PHOTO_HOSTS` in the same environment. Separate multiple verified hosts with commas. Redeploy the preview or restart the local server. Check the job again and choose **Verify download** next to the photo. A successful response means HCP served photo bytes. The probe requests a byte range and stops after the first chunk.

## Import one photo into a test folder

1. Run the pilot on your Mac using `npm run dev`. Use the uploader's Google service account locally via the ignored `credentials/service-account.json` file or `GOOGLE_CLIENT_EMAIL` and `GOOGLE_PRIVATE_KEY` in `.env.local`. The service account needs permission to add files to the destination.
2. Open a completed job, choose **Check photos**, and paste your test folder ID under **Drive destination**. Choose **Check Drive folder**, then confirm the folder name and the service date. The suggested date uses the HCP completion time and the uploader's service time zone.
3. Choose **Import to Drive** beside one JPEG. Open the resulting Drive link and confirm you can view the full photo in the expected `YYYY-Www` folder.
4. Click **Import to Drive** again on the same photo. It should report **Already imported. Reused the same Drive file.** and return the same link. The ignored `.fieldops-hcp-imports/` directory holds Drive ID reservations for retries in this checkout, including after a local server restart.

This test writes only the selected photo and its weekly folder in the confirmed Drive destination. UploadsLog, Corrigo and ServiceChannel are outside this test.

## ServiceChannel setup

1. In Provider Automation, go to **Administration → Integration**. Find your **Provider ID** under **Overview**. If the menu is missing, ask your ServiceChannel representative to enable Integration and confirm you have the **Provider Automation Admin** role.
2. Ask your representative for **Sandbox2** access and confirm the permissions to read assigned work orders and attach photos and notes for the client you want to pilot. Register the FIELD OPS app for OAuth in **App Registration** after the pilot app's callback URL is ready. Store credentials as server-side secrets.
3. Start with one assigned work order. Confirm its tracking number, site, and service date, then link its tracking number to the HCP job ID. If the same order covers multiple visits, also track the individual HCP appointment or visit.
4. In Sandbox2, send a reviewed photo and completion note to the linked order. Verify the attachment on the work order and repeat the sync to confirm it skips duplicates. Keep the crew's required check-in, checkout, and checklist workflow during the pilot. Add job creation, automatic closeout, and invoice submission only after verifying the relevant client permissions and visit rules.

[HCP API key setup](https://help.housecallpro.com/en/articles/8505035-api-overview) · [HCP webhooks](https://help.housecallpro.com/en/articles/5683520-how-to-enable-webhooks) · [ServiceChannel provider integration](https://servicechannel.atlassian.net/wiki/spaces/SCUCP/pages/736496617/API%2BIntegration)
