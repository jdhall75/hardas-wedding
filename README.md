# Hardas Wedding — Seating Finder

Guests scan a QR code, type their name and get their table. Runs as one
Cloudflare Worker (JavaScript) with D1 and static assets.

```
QR → https://seats.example.com/?e=<event>
       │
       ├─ /index.html, /app.js, /styles.css   (assets binding, served at the edge)
       ├─ GET  /api/search?e=&q=               autocomplete (≥2 chars, ≤8 hits)
       ├─ GET  /api/guest/<id>?e=              full seating record
       └─ POST /api/admin/upload?e=&name=      add a named guest list from CSV (Bearer ADMIN_TOKEN)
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

Columns: **Guest**, **Table**, and optionally **Seat** and **Party**. Each upload
**replaces** the whole guest list for that event (or function).

- **With a header row** (the admin page's "My file has a header row" box, ticked by
  default): columns are found by name, in any order, case-insensitive. Also accepted:
  Name / Guest Name / Full Name, First Name + Last Name, Table # / Table Number,
  Seat # / Seat Number, Group / Household / Family. Extra columns are ignored.
- **Without one** (box unticked, or `?headers=0` on the API): columns must be in the
  order Guest, Table, Seat, Party. Leave Seat or Party empty if unused.
- The Party name shows under the guest's name when they look up their seat.
- A header row left in with the box unticked (or a missing header with it ticked)
  is refused with a message saying which way to set the box.

```csv
Guest,Table,Seat,Party
Asha Patel,Table 3,,Patel family
Bo Lee,Table 7,2,
```

## Design notes

- **Matching**: names are normalized (accents, case, hyphens and apostrophes
  folded), and any word can match as a prefix, so "obr" finds "Mary-Kate O'Brien".
- **Privacy**: there's no endpoint that lists every guest. Search needs 2+
  characters and returns at most 8 names.
- **Venue connectivity**: responses are tiny and the assets are cached at the
  edge. Test it on cellular at the venue before the day.
- **Last-minute changes**: re-upload the CSV. API responses are `no-store`, so
  guests see the change right away.

## Event camera (`/camera`)

Guests open it from the seat-finder page ("Share your photos…"), or straight from
`/camera?e=<event>&token=<token>` (the same guest token as the QR). It's an
installable PWA: Android shows an install button, and on iPhone the guest uses
Share › Add to Home Screen. The installed app opens full screen and straight
into the viewfinder.

- **Photos stay on the phone.** The camera saves every shot (with its filter) in
  the browser's storage on the guest's phone; nothing is uploaded automatically.
  The badge on the thumbnail counts photos not sent yet.
- **Shutter** sits in the middle at the bottom, like the stock camera apps. The
  thumbnail on the left opens the newest photo full size; the switch button is
  on the right.

## Share page (`/share`)

Where guests choose what goes to the couple. Linked from the seat finder, from
the camera's thumbnail, and at `/share?e=<event>&token=<token>`.

- **From the event camera:** every shot on this phone. Tap a photo to see it
  full size (swipe or use the arrows to move between them, select it, or delete
  it); tap the circle in the corner to select without opening.
- **From your phone:** a picker for the phone's own photos. They're converted
  to JPEG on the phone first, which also strips location and other metadata. A
  photo already sent from this phone is marked "Already sent".
- **Send** uploads only the selected photos, with retry; they keep sending after
  the page is closed and the next time the camera or share page opens.
  **Save to phone** copies event-camera photos to the camera roll (share sheet)
  or downloads. **Delete** takes two taps.
- In the admin photo list, each photo's `source` is `front`, `back` (event
  camera) or `library` (picked from the guest's phone).
- **Flash (back camera):** uses the camera's own flash where the browser allows it
  (Chrome on Android through ImageCapture), and falls back to the torch. iPhone
  browsers don't give web apps the flash or torch, so the button is hidden there.
- **Ring light (front camera):** the screen turns white around the preview and
  flashes fully white at capture. Toggle it with the ring button at top left.
- **Uploads:** each photo goes to the R2 bucket `hardas-wedding-photos` under
  `<event>/p/`. Photos wait on the phone (IndexedDB) until there's signal, and
  retry with backoff. Nothing is lost if guests shoot with no connection.
- Photos are saved as JPEGs at up to 4032 px on the long edge (about 2–5 MB).
  The server rejects anything that isn't a JPEG, and anything over 20 MB.

**Getting the photos:** `/admin.html` › Photos shows a gallery, newest first,
laid out like the guests' share page. Tap a photo to see it full size (swipe or
arrows for the next one), or tap its circle to select it. Use **Select all**, then
**Download** for one zip of the selection (a single photo downloads as a JPEG),
or **Delete**, which needs two taps (bulk delete is `POST /api/admin/photos/delete`
with `{"keys": [...]}`). **Save all to a folder…** (Chrome or Edge on a
computer) writes every photo into a folder you pick. For a very large set, sync
the bucket with rclone, using an R2 API token (dashboard › R2 › Manage API tokens):

```bash
rclone copy r2:hardas-wedding-photos/deanna-rohan/p ./wedding-photos --progress
```

**Cost:** R2 storage is $0.015 per GB a month after the free 10 GB, and
downloads are free. 150 guests taking 30 photos each is roughly 15 GB, about
$0.08 a month.

### Filter artwork

The Champagne filter uses `public/art/toast-glasses.webp`, cut out of an AI-generated
image on a flat magenta backdrop:

```bash
python3 tools/key-magenta.py source.jpg public/art/toast-glasses.webp
```

The script removes the backdrop while keeping clear glass see-through, then crops to the
artwork. The names and date are drawn on top by `overlays.js` (`TOAST_ART` holds the bowl
positions in the image's pixels; `WEDDING` holds the surname and date). To swap the art,
run the script on the new image, then update the size and positions in `TOAST_ART`.

## Multi-day schedule (functions)

In the admin page, **Load schedule** and add each function (Mehndi, Sangeet, Wedding…)
with a name, a start date and time (in the admin device's time zone) and a **seating**
switch. Tick **Guests have assigned seats** and choose which uploaded **guest list** the
function uses from the dropdown. One with no list chosen uses the **main list**.

### Guest lists

There is one upload form, at the top of the admin page: give the list a **name**, choose
the CSV and upload. Names are unique within an event (upper and lower case don't count; a
repeat is refused). Under the form every uploaded list is shown with its **created date**, its
guest and table counts, the functions that use it, and a **Delete** button (tap twice). To
replace a list, delete it and upload the corrected file under the same name. The first list
an event gets becomes its **main list**: the one guests search when there is no schedule,
and the fallback for a seated function with no list chosen. Deleting a list sends the
functions that used it back to the main list (if it was the main list, the oldest remaining list takes over).

The guest home page follows the schedule. The *current* function is the last one to have
started (or the first, before anything starts). If it has seating, guests see seat search
for that function's list; if not, they see the camera, share and gallery links. With no
functions at all, the page always shows seat search (the original behaviour).

### Editing guests

**Edit guests** in the admin page shows one list as a table (Guest, Table, Seat, Party). Double-click a
cell (tap it on a phone, or press Enter on it) to edit it; changed cells turn light green. **Delete** marks
a guest for removal (**Undo** takes it back). **Save changes**, in the table header, sends every edit and
delete together, or none of them if one is refused (an empty name or table, or two guests with the same
name). **Discard** drops the unsaved edits. A box above the table finds a guest by any text in the row.

**Export CSV** (next to the list picker) downloads the saved list as `<list name>.csv` with the columns
Guest, Table, Seat, Party, the same layout the upload form reads, so an exported file can be uploaded again.
Unsaved edits are not in the file; press **Save changes** first. The API is `GET /api/admin/export?e=&list=`.

### Photo albums

Each function is a photo album. A function can also have an optional **end** time; left
blank, its photo window is 6 hours (or until the next function starts, if that's sooner).
A photo goes in an album one of three ways:

1. **By time taken (automatic).** The phone's clock for event-camera photos; the EXIF
   capture date for photos picked from the phone's library (falling back to the file's
   date). Photos taken outside every window (overnight, before the first function, after
   the last) are **Unsorted**.
2. **The guest picks it.** The share page asks *Which event are these from?* (default:
   go by when each was taken), for people sending photos that night or days later.
3. **Admin moves it.** In the photo panel, *Show: Unsorted* lists the stragglers; select
   photos and use *Move to album*. *By time taken (automatic)* undoes a move.

Albums are an index in D1 (`photos.function_id`); the files in R2 don't move. Deleting a
function sends its hand-filed photos back to automatic. Zip downloads and *Save all to a
folder* put each album in its own folder.

## Guest gallery (`/gallery`)

Every photo guests send shows up straight away, newest first, with tabs per function.
No names or times are shown. Guests can save any photo to their phone. New photos appear
at the top every 20 seconds or so.

- **Just for Deanna & Rohan**: a switch on the share page. Those photos never appear in
  the gallery (marked *Couple only* in admin).
- **Hide**: in the admin photo panel, select photos (or open one) and press *Hide*.
  Hidden photos disappear from the gallery and slideshow; *Show to guests* brings them back.
- The gallery closes **30 days after the last function starts**. Admin keeps full access.

## Slideshow

`/slideshow?e=<event>&token=<token>` (the guest link with `/slideshow` in place of `/`) runs a
full-screen crossfade of the gallery on any TV or laptop. New photos jump the queue.
Kiosk tablets run the same slideshow by themselves: after a minute idle on a clean search
screen, or the whole time during a function without seating. A tap returns to the search;
five quick taps open the kiosk switch.

## Photo credits

The "Your name" field on the camera and share page suggests full names from every seating
list (free text still works for plus-ones). The name is remembered on the phone, so the
camera shows *Photos credited to …* instead of asking again. Finding your seat on the home
page fills it in too (not on kiosk tablets). iPhone home-screen apps have their own
storage, so the installed camera asks once more.

## Kiosk mode (tablet at the venue)

Open the guest link on the tablet, then tap **Welcome** five times quickly (or press
Ctrl+Shift+K on a keyboard). Choose a 4–8 digit exit code and kiosk mode turns on:

- Only the name search and the result remain: no camera, photo or other links,
  no long-press menus or text selection.
- A result clears itself after 30 seconds (and any half-typed name after a minute
  idle), with the keyboard down, ready for the next guest.
- The screen stays awake, and on Android it goes fullscreen.
- It survives reloads. It is stored on that tablet only, and only a salted hash of
  the code is kept.

To leave, do the same five taps and enter the code. Five wrong codes lock it for
30 seconds. Forgot the code? Clear the site's data in the browser settings.

For a fully locked tablet, also use the OS lock: **Guided Access** on iPad
(Settings › Accessibility) or **App pinning** on Android (Settings › Security).
These stop guests from leaving the browser.

## Phone-side errors

When a guest's phone hits a problem (for example a photo that couldn't be saved), it reports
it to `POST /api/log`. The report needs the guest token, is capped at 2 KB, and each event
accepts at most 30 reports a minute; the newest 500 are kept. Read them with:

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" "https://hardas.whereamisitting.app/api/admin/errors?e=deanna-rohan"
```

They also appear as `clientError` in Workers Logs (or `npx wrangler tail`).

## Admin sign-in (code by text)

The admin page is invite-only. Each event has a list of people (**People** section) who sign in
with a 6-digit code texted to their mobile number. The `ADMIN_TOKEN` secret still works as the
master key ("Use the admin token instead"), so nobody can be locked out.

**First time:** sign in with the admin token, then add yourself under **People** as an *Owner*.
Owners can add and remove people; *admins* can run the event but not change the list. After that,
sign in at `/admin` with your number. A browser stays signed in for 30 days (HttpOnly cookie; only
a hash is stored).

**Twilio Verify setup.** Cloudflare can't send SMS, so texts go through Twilio Verify (about $0.05
per successful sign-in plus the SMS fee; Verify needs no 10DLC registration of its own). Twilio is
only called for numbers on a list, so strangers can't run up the bill.

1. Create a Twilio account, then in the console: Verify › Services › Create, name it
   "Wedding admin", and keep the SMS channel on. Copy the Service SID (`VA…`).
2. Set the secrets in the Cloudflare dashboard (Worker › Settings › Variables and Secrets) or with:
   ```bash
   npx wrangler secret put TWILIO_ACCOUNT_SID   # AC…
   npx wrangler secret put TWILIO_AUTH_TOKEN
   npx wrangler secret put TWILIO_VERIFY_SID    # VA…
   ```
3. Add credit to leave trial mode: on a trial account, texts only reach numbers you've verified in
   the Twilio console.

US numbers can be typed any way (`540-555-1234`, `(540) 555 1234`); others need `+` and the country code.

**Limits:** a code works for 10 minutes and 5 tries; 3 codes per number per 15 minutes; 10 per
network per hour. Removing someone signs them out of that event at once.

**Local dev:** without the Twilio secrets, `wrangler dev --var DEV_CODE_ECHO:1` makes the code itself
and returns it in the response (localhost only); the sign-in form fills it in for you.
