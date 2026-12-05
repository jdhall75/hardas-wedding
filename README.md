# Hardas Wedding — Seating Finder

Guests scan a QR code, type their name and get their table. Runs as one
Cloudflare Worker (JavaScript) with D1 and static assets.

```
QR → https://seats.example.com/?e=<event>
       │
       ├─ /index.html, /app.js, /styles.css   (assets binding, served at the edge)
       ├─ GET  /api/search?e=&q=               autocomplete (≥2 chars, ≤8 hits)
       ├─ GET  /api/guest/<id>?e=              full seating record
       └─ POST /api/admin/upload?e=            CSV replace (Bearer ADMIN_TOKEN)
                    │
                    └─ D1: guests(event, display_name, search_key, table_name, seat, party)
```

## Deploy (GitHub → Workers Builds)

The D1 database `seating-finder` already exists and is migrated; its ID is in
`wrangler.toml`.

1. Cloudflare dashboard → Workers & Pages → Create → **Import a repository** →
   pick this repo. Keep the default deploy command (`npx wrangler deploy`).
2. After the first build: Worker → Settings → Variables and Secrets → add
   `ADMIN_TOKEN` as a **Secret** (`openssl rand -hex 32`).
3. Open `https://<worker-url>/admin.html`, upload your CSV, download the QR.

Every push to `main` redeploys. If you add a migration, run
`npm run db:migrate:remote` once.

## Local dev and tests

```bash
npm install
npm run db:migrate:local
echo 'ADMIN_TOKEN=dev' > .dev.vars
npm run dev                  # http://localhost:8787/admin.html
npm test                     # unit tests + API tests against a real local wrangler dev
```

## Optional Python CLIs

```bash
ADMIN_TOKEN=... uv run scripts/upload_guests.py guests.csv --event deanna-rohan --url https://<worker-url>
uv run scripts/make_qr.py "<guest link>" -o qr.svg
```

## Guest access token

Every event gets a random 20-character token, created on its first upload. The
search and lookup endpoints return 403 without the right token, so only people
who scanned the QR code can look anyone up.

- **Getting the link:** after an upload, `/admin.html` shows the full guest link
  (`/?e=<event>&token=<token>`), a QR code for it and a **Download QR (SVG)**
  button. **Show QR link** shows it again later.
- **Re-uploading** the CSV keeps the same token, so printed QR codes keep working.
- **New guest token** issues a fresh token. Every QR code already printed stops
  working, so only use it if the link has leaked.
- **On the guest's phone**, the page saves the token on the device and removes it
  from the address bar. A refresh still works, but a copied link or screenshot
  doesn't carry the token.

## CSV format

`name,table[,seat][,party]`. The header is case-insensitive. Each upload
**replaces** the whole guest list for that event.

## Design notes

- **Matching**: names are normalized (accents, case, hyphens and apostrophes
  folded), and any word can match as a prefix, so "obr" finds "Mary-Kate O'Brien".
- **Privacy**: there's no endpoint that lists every guest. Search needs 2+
  characters and returns at most 8 names.
- **Venue connectivity**: responses are tiny and the assets are cached at the
  edge. Test it on cellular at the venue before the day.
- **Last-minute changes**: re-upload the CSV. API responses are `no-store`, so
  guests see the change right away.
