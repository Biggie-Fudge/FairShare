# Fair Share

Trip receipt splitting for travel companions. Snap a receipt in euros or dollars, pick who paid and who shares it, and everyone sees who owes whom. No accounts: each trip has a private link plus a PIN.

Same deploy pattern as Pompano Deal: GitHub repo, Render Blueprint, GoDaddy CNAME.

## Deploy on Render (about 10 minutes)

1. **GitHub.** Create a new private repo, for example `Biggie-Fudge/FairShare`. Upload everything in this folder through the web UI ("Add file", "Upload files"). Keep `index.html` inside `public/`. Do not upload `node_modules`.

2. **Render.** New +, Blueprint, pick the repo. Render reads `render.yaml` and asks for two values:
   - `ANTHROPIC_API_KEY`: a key from console.anthropic.com. This is what reads the receipts. Leave it blank and the app still works with typed-in totals.
   - `DATABASE_URL`: the **Internal Database URL** of a Render Postgres. You can reuse the Postgres that Pompano Deal already writes telemetry to. Fair Share only creates tables starting with `fs_`, so nothing collides.

   `SESSION_SECRET` is generated for you. Click Apply and wait for the first build.

3. **Check it.** Open `https://<your-service>.onrender.com/healthz`. You want `"store":"postgres"` and `"scanning":true`.

4. **Subdomain.** In Render, Settings, Custom Domains, add `split.ctrlaltelite.io` (or whatever name you like). In GoDaddy DNS add a CNAME with host `split` pointing at the target Render shows you. SSL is issued automatically.

5. **Link it from www.** In WordPress add a menu item or button pointing at `https://split.ctrlaltelite.io`. The WordPress host can't run Node, so the app itself lives on the subdomain, the same way the game lives on `play`.

## Things to know

- **The database matters.** Without `DATABASE_URL` the app saves to a local file, and Render's free web service wipes that file on every redeploy or restart. If the Postgres you use is on Render's free plan, check its expiry date in the dashboard before a long trip. Trip settings has a CSV download as a backup.
- **Free tier sleep.** Same as the game: after about 15 minutes idle the first load takes 30 to 60 seconds.
- **API spend.** Each scan is one small API call, typically well under a cent on the quick model. The server caps scans at 150 per day across all trips. Change that with `MAX_SCANS_PER_DAY`.
- **Privacy.** Anyone with the trip link and the PIN can see and edit that trip. PINs are stored hashed. Send the link and the PIN in separate messages.

## Optional environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `SCAN_MODEL` | `claude-haiku-4-5-20251001` | Model for the first, fast read |
| `SCAN_MODEL_CAREFUL` | `claude-sonnet-5` | Model for "Read it again more carefully" |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Point at a gateway that speaks the Anthropic Messages API |
| `MAX_SCANS_PER_DAY` | `150` | Daily cap across all trips |

## Run locally

Requires Node 18+.

    npm install
    ANTHROPIC_API_KEY=sk-ant-... node server.js

Open http://localhost:3000.

## Files

- `server.js`: Express API, Postgres storage, receipt reading
- `public/index.html`: the whole front end
- `render.yaml`: Render Blueprint
