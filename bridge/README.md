# Pick Check bridge

Connects the Pick Check gun app to Cultivera Pro. The picker types (or scans) an order number on the
Zebra; the bridge looks the order up in Cultivera and returns every line with its allocated lot
barcodes and units. Nothing is copied or pasted.

> Moving the bridge to another PC? Follow **MOVE-TO-NEW-PC.md** in this folder.

## One-time setup (on the PC that will stay on)

1. Install **Node.js LTS** from https://nodejs.org (accept the defaults).
2. Copy `config.example.json` to `config.json` and fill in:
   - `cultiveraUsername` / `cultiveraPassword`: a Cultivera Pro login for the bridge. A dedicated
     user with read access to Fulfillment is best, so nobody's personal password sits in a file.
   - `port`: leave at 8080 unless something else uses it.
   - `accessKey`: optional. If set, the gun asks for it once and remembers it.
3. Double-click `start.cmd`. It prints the address to open on the gun, e.g. `http://192.168.1.25:8080/`.
4. Optional: double-click `install-autostart.cmd` so the bridge starts by itself at Windows login.

Give the PC a fixed IP (or a DHCP reservation on the router) so the gun's bookmark never changes.
Windows may ask to allow Node through the firewall the first time: allow it on **Private** networks.

## On the gun

Open Chrome, go to the bridge address, and add it to the home screen. That is the whole install.

DataWedge (pre-installed on Zebra Android devices) types each scan into the page as keystrokes.
The app accepts a scan with or without a trailing Enter, so the default profile works as shipped.
If the gun beeps but nothing happens on screen, check DataWedge > Profile0 > **Keystroke output**
is enabled, and that under **Decoders** the QR Code decoder is on.

## What the bridge calls in Cultivera

| Purpose | Endpoint |
|---|---|
| Sign in | `POST /api/v1/auth/sign-in` (JWT, valid about a day; re-login is automatic) |
| Order number to id | `GET /api/v1/orders/get-order-by-number/{orderNo}` |
| Pick list | `GET /api/v1/fulfillment/order-pick-list/{id}` |
| Search (optional) | `POST /api/v1/orders/find-order-numbers` |

These are the same calls Cultivera's own web app makes. They are not a published API, so a Cultivera
update could change them; if the bridge starts logging errors, that is the first place to look.

## Publishing it as https://oleumorders.com

The bridge stays on the warehouse PC. A free Cloudflare Tunnel makes it reachable from anywhere
with HTTPS, and the app is protected by a shared password. The site uses its own domain,
**oleumorders.com**, registered at Cloudflare (about $10/year). **oleumlabs.com is not involved**:
its DNS stays at GoDaddy and no record on it is touched.

1. In `config.json`, set `"appPassword"` to the team password everyone will use to sign in.
   After that it is changed on `/admin` → **Team password** (asks for the current one; devices already
   signed in stay signed in unless "Sign out every other device" is ticked).
   (While it is empty the app is open to anyone on the LAN, which is fine for local testing only.)
2. Cloudflare dashboard > **Domain Registration** > Register domains > `oleumorders.com`.
   A domain registered at Cloudflare is automatically a zone in the account, which is all the
   tunnel needs.
3. Right-click `setup-tunnel.cmd` > **Run as administrator**. It installs `cloudflared`, opens a
   browser for you to sign in to Cloudflare (choose the **oleumorders.com** zone), creates a tunnel
   named `pickcheck`, adds DNS records for `oleumorders.com` and `www.oleumorders.com`, and installs
   the tunnel as a Windows service so it starts with the PC.
4. Keep `start.cmd` running (or run `install-autostart.cmd` once). About a minute later,
   https://oleumorders.com works on any phone or PC. Sign-ins last 30 days per device.
5. Optional: at GoDaddy, forward `orders.oleumlabs.com` to `https://oleumorders.com` (Domain >
   Forwarding > Subdomain). That is a redirect only; it changes nothing else on oleumlabs.com.

To change the address later, edit `HOSTNAME` at the top of `setup-tunnel.cmd` and rerun it.
To revoke every signed-in device at once, delete `bridge\data\sessions.json` and restart the bridge.

(Moving oleumlabs.com itself to Cloudflare was ruled out: several other sites and the email
records live on that domain and Cloudflare's import missed some of them. ngrok was ruled out on
price: its bring-your-own-domain plan is $20/month.)

## Opening an order without typing

Cultivera's printed pick list has no barcode, so the app offers these ways to open an order
without typing:

- **Photo of pick list** (home screen button). The camera opens with a wide box; fit the top of
  the printed sheet ("PICK LIST # 15685") in it and tap **Read order number**. The number is read
  off the paper on the phone itself (no cloud service), the app confirms it against Cultivera and
  shows the customer name, and **Open order** loads it. If the pick list was printed from the
  bridge (below) its QR code is read automatically, no tap needed. First use downloads the text
  reader (about 7 MB) from the bridge; after that it is cached.
- **Scan any package on the order.** On the home screen, scanning a lot barcode (a package label
  or a lot tag) looks the lot up across all open orders and opens the matching order. If the same
  lot is allocated to several open orders, the app lists them to choose from.
- **Print the bridge's pick list.** Open `https://oleumorders.com/picklist/15685` (or tap
  **Print pick list** on the order screen) for a printable pick list that matches Cultivera's but
  adds a **QR code of the order number** and the **slot location** for every line.

The order-number box stays on the home screen for typing. (`/api/open-orders` still lists the
orders waiting to be picked, for any future office page.)

## Scanning with a phone camera (backup for the Zebra)

On any phone, the pick screen has a **Camera** button and the home screen has **Scan order
barcode with camera**. The phone's camera reads Code 128, QR, EAN/UPC, Code 39, Data Matrix and
ITF labels and feeds them into the same checks as the Zebra's scanner. It uses the browser's
built-in barcode detector when available and otherwise a decoder bundled at
`bridge\static\zxing.min.js`, so nothing is fetched from third-party sites.

- The **Inventory** screen has a Camera button too, so a phone or tablet with no scanner can put away and move
  stock: scan the code on the item, then the slot label. The camera closes while the Confirm question is on screen
  and comes back for the next item; **Done** turns it off. A label still in view after Confirm is not read again
  until it has left the picture.
- Camera access only works on a secure address: https://oleumorders.com (or http://localhost).
  On the plain LAN address browsers refuse to open the camera, and the buttons are hidden.
- The first time, the phone asks to allow the camera; if it was refused, iPhone: Settings > Safari
  > Camera > Allow, then reload.
- The scanner keeps running between units; the same label held in view is counted once. Tap
  **Done** to close it. A **Light** button appears on phones whose torch can be controlled.
- The labels are small QR codes, so the scanner is tuned for them: it asks for the highest camera
  resolution, starts at 2x zoom on phones that allow zoom control (a **Zoom** slider appears), and
  decodes an enlarged crop of the square target box. Hold the phone 4-6 inches away and fill the box
  with the code; the phone cannot focus closer than that, so zoom in rather than moving closer.

## Item locations from the Inventory Key spreadsheet

The bridge reads `Inventory Key.xlsx` and shows a slot (e.g. `HC 01`) on every pick-list line it
can match. Matching uses the tab's **Item Name** (the strain) plus **Product Type** against the
Cultivera product name, so "GSC" on the Honey Crystal tab and "GSC" on the Live Resin tab each go to
the right product. The `locations` block in `config.json` controls it:

- `file`: the workbook's path on the bridge PC, if OneDrive is synced there with the work account
  (e.g. `C:/Users/<user>/OneDrive - OLEUMLABS/Inventory Key.xlsx`; forward slashes are fine). The
  bridge re-reads the file whenever it changes.
- `url` (instead of `file`): a OneDrive **"Anyone with the link"** share link to the workbook. The
  bridge downloads it itself every `refreshMinutes` (default 5), so no OneDrive sign-in is needed on
  the bridge PC. This is the setup used on the warehouse PC, whose OneDrive is a personal account
  that cannot sync a business file. The bridge adds `download=1` and follows SharePoint's redirects
  with cookies; a 403 means the link is not set to "Anyone with the link".
- `sheets`: the tabs that are mapped. Unmapped tabs are ignored until you add them here.
- `overstockOnlyTypes`: product families with no fixed slot. These get a location only when the
  Overstock tab lists them, otherwise the line shows no location. Samples are treated the same way.
- If a product is on its regular tab *and* on Overstock, both show, e.g. `HC 01 · OS 12`.
- `barcodeColumn` (the sheet's **Barcode** column): when a lot's barcode is on the sheet, that row's
  slot wins outright, per lot. Full barcodes or just their last 4+ digits both work.
- **Nothing matched?** The line shows its product line as the location, e.g. `Liquid Diamond` or
  `Live Resin Cartridge` (the product name minus strain, size and pack), so the picker still knows
  which section to go to. The gun shows these in a dimmer style than real slots.

Order of precedence: barcode on the sheet, then item name + type, then the product-line fallback.

`/api/health` reports whether the workbook loaded and how many rows each tab contributed.

## Inventory: where every lot sits (`/inventory`)

The Inventory page (the slot map; the old address `/slots` still opens it) takes over from the Inventory Key spreadsheet. It is kept on the bridge (`data/slots.json`), not in a
workbook, and it holds **one lot per slot**. Until it is switched on it runs alongside the spreadsheet and changes nothing
on pick lists, so it can be filled in and checked first.

- **Stock.** The bridge reads Cultivera for every lot on hand: units for sale, plus units held by orders that are not
  released yet (`POST /v1/product/available-products`, `POST /v1/product/available-batchs/{productId}`, and the pick
  lists of unreleased orders). It is read again every 10 minutes at most. "To pick" is what orders hold that the gun has
  not finished picking.
- **Putting a lot in a slot.** On the gun: Home, **Inventory**, scan the lot label and the slot label in either order. With no
  label to scan, type the slot (`HC 01`) or the lot's last digits. On `/inventory`: type a slot next to a lot, or a lot next
  to an empty slot. A lot put in a new slot leaves its old one. A slot that holds another lot asks before it is replaced.
- **When a slot empties.** Only when a person moves its lot or takes it out: on the gun (Inventory, scan the slot,
  **Take this lot out**; or Audit, **Empty** / **Slot is empty**) or on `/inventory` (**Empty**). Nothing empties by
  itself. There is no "move to overstock below N units" rule.
- **Sold out.** A lot with none for sale and none waiting to be picked on two stock readings at least 20 minutes apart,
  and no units in Cultivera's Batches list either, is marked **sold out** and stays in its slot (the count in Cultivera
  can be wrong; units may still be on the shelf). The mark goes when Cultivera shows stock for it again. Both are
  written to the change log. `/inventory` has a **sold out only** filter. Until 2026-12-23 such a slot was emptied
  automatically.
- **A lot that is not for sale yet** is put away like any other: when a lot is not on the for-sale list the bridge looks
  it up in Cultivera's Inventory > Batches list (`POST /v1/product/get-product-batches/`, read-only) and uses its real
  barcode and product name. Whether clients can order it is read one level up, from the Manage Menu page
  (`POST /v1/product/menu`, `Status` 1 = Available): the lot's parent product is Available there or it is not. The
  batch's own Availability flag is not used. The gun and the page say when clients cannot order the product yet. It is never marked sold out
  until Cultivera has had it for sale or on an order.
- **A lot Cultivera has no stock for at all** can still be put away, by its whole barcode or its last digits: the gun
  asks first, the page asks for the product name. It takes its real barcode, name and counts once Cultivera lists a lot
  ending in those digits.
- **Weekly email.** Every Monday at 7:00 am (config `slotMap.report`: `on`, `day` 0-6 with 1 = Monday, `hour`,
  `minute`) the bridge emails the lots that sit in a slot whose product is not Available on the Manage Menu page, the ones put
  away in the last 7 days first, to the address the other bridge emails go to. The same list is on `/inventory` under
  **In a slot, not available for sale**, with **Email this list now**.
- **Audit** (gun: Home, **Audit**). The same screen in another mode: scan a slot and the item in it. A lot where the page
  says it is, with 10 or more units, is ticked off with no typing. A lot Cultivera has no stock for, or fewer than 10 of
  (config `slotMap.audit.countUnder`; "units" = for sale plus waiting to be picked), has to be counted first; the count
  is not shown beforehand. A lot Cultivera has no stock for needs its whole barcode (scan the label) and is put in the
  slot under the name Cultivera had for it (`POST /v1/product/get-depleted-product-batches/`, read-only). After the
  count: **Save in** that slot, or **Move to another slot** and scan the slot it goes to.
- **Put back.** A slot the old rule emptied (pill "sold out: to be checked") has a **Put back** button on
  `/inventory` (`POST /api/slots/put-back {slot}`): its lot goes back in and keeps the status "sold out: to be
  checked" until an audit has been there (scanned it in that slot, counted it, or found the slot empty) or a person
  moves it or takes it out.
- **Sold-out slots.** A slot whose lot is marked sold out (and has not been counted since), a lot that was put back,
  and a slot the old rule emptied, is to be checked. The Audit screen lists those slots;
  the user taps **Empty** on the list, or scans the slot and taps **Slot is empty**, or scans what is still in it
  (counted as above). **Slot is empty** on a slot the page says holds a lot takes that lot out; when Cultivera still
  shows units of it, it goes in the audit email as counted 0. The mark goes when the
  slot is confirmed empty, when a lot is put in it, or when its old lot turns up in any slot.
- **Audit list.** Inventory page, **Email the audit list now** (`POST /api/audit/list {send:true}`): the slots to walk:
  sold-out slots to check, lots Cultivera shows 0 of that are still in a slot, and lots under 10 units to count.
- **Audit email.** At 5:00 pm (config `slotMap.audit.hour` / `minute`) on a day the audit found something to fix, one
  email: lots to add back in Cultivera (it shows 0 units) with whole barcode, product, units counted, slot, who and
  when; barcodes Cultivera has never listed; and counts that differ from Cultivera. Nothing to fix = no email. Kept in
  `data/audit-log.jsonl`. The bridge never changes inventory in Cultivera.
- **Slots** are added on `/inventory` (`HC 01-36` adds a range). The page has no button to remove a slot. **Slot labels**
  print from the same page, one 2.25 x 3 inch landscape page per label (the slot and a QR code of it): all of an area, or one label.
- **Reading the workbook.** "Read the Inventory Key workbook into the map" adds every slot on the workbook and places
  each row whose barcode points at exactly one lot in stock. Rows with no barcode are placed only if asked, and only when
  exactly one lot in stock has that name. It never moves or overwrites a lot already on the map.
- **Switching over.** "Switch pick lists to this page" on `/inventory` (config `slotMap.use`). From then on the gun shows
  each lot's slot from the map, and a lot with no slot shows only its product line. It can be switched back.
- Every change is kept in `data/slot-log.jsonl` and listed at the bottom of `/inventory`.
- **Location history.** `/inventory`, **Location history** (`GET /api/slots/history?q=`): type a product name, barcode
  digits or a slot name. For each lot: every slot it has been in, when it was put there and by whom, and when and why it
  left (moved, taken out by hand, replaced, found empty in an audit, or sold out: count reached 0 in Cultivera), with
  what an audit found there: units found of a lot Cultivera showed 0 of (the ones on the 5 pm email to add back), a
  barcode Cultivera never listed, or a count and what Cultivera showed. The page does not know whether the units were
  then added back in Cultivera. It is read from the change log, so a lot that sold out and is off the page is still found. With
  nothing typed it lists the lots that left a slot most recently and are in no slot now. A lot the workbook placed has
  no line of its own in the log: its stay starts at the workbook reading.

## If the warehouse PC goes down

What still works: any order already loaded on the gun can be picked to the end (the gun keeps the
order and queues its log locally, and sends the log when the bridge is back). What stops: opening
new orders, locations, reports.

Failover, about two minutes on any Windows PC that has this folder with a `config.json` and the
tunnel files in `%USERPROFILE%\.cloudflared` (Annie's laptop has both):

1. Right-click `takeover.cmd` > Run as administrator. It starts the bridge, installs and starts
   the tunnel service, and prints the tunnel's connections. oleumorders.com then works again.
2. When the warehouse PC is back and its bridge answers, run `standdown.cmd` (as administrator)
   on the stand-in PC so only one machine serves.

Nothing on the warehouse PC is unique: the code is on GitHub, the workbook is a share link, and
the tunnel identity is the three `.cloudflared` files. Keep a copy of `config.json` and those three
files somewhere safe (they hold passwords; not in GitHub). The one thing that lives only on the
serving PC is the pick history in `bridge\data\`; download it now and then from the reports page
(Download CSV) if it matters.

For a setup that does not depend on any office PC at all, the bridge can run on a small cloud
server (about $5/month) with exactly the same files; the gun would not notice the difference.

## Pages

- `/` the pick app (gun, phone)
- `/reports` pick numbers, orders, shortages reported from the gun, event log
- `/admin` bridge software (version, update, roll back), shortage email settings, ERP link, daily manifest run
- `/picklist/<orderNo>` printable pick list with QR code and locations

## Shortages: what the picker does, what the office gets

1. The picker scans what can be found, taps the line → **Mark line short (can't find the rest)** →
   confirms "found 5 of 8". The line counts as done on the gun.
2. The bridge immediately emails the office: order, customer, product, lot barcode, ordered/found,
   picker, and a link to the order in Cultivera. It appears on the reports page under **Shortages
   reported from the gun** until withdrawn.
3. The picker finishes the order as usual. **Finish** with only short lines gives "Complete with N
   short lines" (the order is done on the gun) and, if the ERP link is on, the order is marked
   Picked in the ERP with a `SHORT (gun): …` note. No second email; the finish shows in the
   event log on the reports page.
4. The office adjusts the quantity in Cultivera. If the picker still has the order open,
   **Refresh from Cultivera** pulls the new quantity and the line shows complete.

Lines that are neither picked nor marked short show as MISSING and block Finish until resolved.

Email setup: reports page → **Shortage emails → Settings**. Any SMTP mailbox works; the simplest
is a Gmail address with an app password (server `smtp.gmail.com`, port 465). Enter the recipient(s),
tick Enabled, Save, then **Send test email**. Settings are stored under `notify` in `config.json`.

## ERP link: mark orders Picked on the deliveries page

When the gun completes an order (every unit scanned, or Finish & verify, per the setting), the
bridge marks that order **Picked** on production.oleumlabs.com → Sales → Deliveries, exactly as the
page's own "Mark picked" button does: `crm_deliveries.pick_status = 'picked'`, `picked_at = now`,
`updated_by = <ERP account>`. Only orders already on that calendar are touched; others are logged as
skipped. Orders already Picked / Picked up are left alone. (The ERP stores order numbers as text
such as `ORD - 15759`; the bridge matches on the digits, so any of those spellings work.)

Set it up on the reports page → **ERP link → Settings**: enter an ERP email + password (an account
that is allowed to edit deliveries), tick Enabled, Save, then **Test connection**. The login is
stored in `config.json` under `erp` on the bridge PC; nothing is typed on that PC. The same panel
can check an order's ERP status or mark one by hand. Each attempt is recorded in the event log as
`erp_marked` / `erp_failed`.

How it authenticates: Supabase password sign-in to the Hub (formerly Oleum ERP) project. Since the
Oleum Hub rename (Nov 2026) the Hub keeps its `crm_*` tables in that same project and the bridge
updates `crm_deliveries` there with the signed-in user's token. Before that the tables lived in a
separate CRM project reached with a token from the `crm-read-session` function; the bridge falls
back to that only if the main project has no `crm_deliveries` table (`erp.crmTables`: `auto` |
`local` | `legacy`). Project URLs and anon keys are the public ones embedded in the Hub site; they
are defaults under `erp` in config and can be overridden.

## Pickups: orders leaving the facility

Home screen → **Orders leaving today** lists what the Hub deliveries calendar shows for today,
grouped by driver (an order sits on its pickup day, `crm_deliveries.scheduled_date`, or with none
set on the order's estimated delivery date, the same rule the Hub uses). Each card shows the pick
state and the live Cultivera status. Tapping **Picked up** (or scanning the order's pick-list code),
or **All N picked up** for a driver's load, does two things per order:

1. marks it **Picked up** in the Hub (`pick_status = picked_up`, `picked_up_at = now`);
2. releases it in Cultivera through the Hub's own `cultivera-gateway` function
   (`fulfillmentReleaseOrder`), as the saved Hub login, so the Hub's permissions, feature switches
   and duplicate protection apply.

Cultivera only releases an **Invoiced** order. Anything else is still marked picked up, the release
is skipped, the gun says so, and the office gets one email per burst of pickups (same mailbox as
shortage emails). The card then stays amber with a **Release in Cultivera** button that appears once
the order is invoiced. Undoing a release is done in the Hub (Cancel Release), not on the gun.

Event log rows: `pickup_marked` / `pickup_failed`, `cultivera_released` /
`cultivera_release_skipped` / `cultivera_release_failed`. API: `GET /api/pickups[?day=YYYY-MM-DD]`,
`POST /api/pickups/mark {orders:[...], picker}`.

## Daily manifest run (Mon to Thu, through the Hub)

Monday to Thursday at 2:00 pm the bridge manifests, invoices and emails the orders leaving on the
next pickup day: tomorrow, or the coming Monday when it runs on a Thursday (nothing leaves Friday).
It runs on the warehouse PC with the saved Hub login, so no laptop, browser or Claude session has to
be open. Switch and settings: `/admin` → **Daily manifest run**.

Modes (`manifest.mode` in config, changed from `/admin`):

- **preview** (the default): does every check, files nothing, emails what it would have done.
- **live**: files the manifests and invoices and emails the stores.
- **off**.

Per order on the Hub calendar for that day, by Cultivera status: Sublotted → manifest, start
quarantine, invoice, email; Manifested / Quarantined → invoice, email; Invoiced → only the email, and
only if an earlier run invoiced it without getting the email out. Everything goes through the Hub's
`cultivera-gateway` function (`fulfillmentSaveAndManifestOrder`, `fulfillmentStartQuarantine`,
`fulfillmentInvoiceOrder`, `fulfillmentEmailInvoice`), the same calls the Hub's buttons make, so the
Hub's permissions and switches apply. It never cancels, releases, shorts or reschedules anything.

A live run works in two passes, the way the office does a batch: every manifest first, then invoice and
email. Cultivera does not offer Invoice until the CCRS manifest report has gone through (usually within a
minute); the run waits up to 4 minutes per order for that, and an order still waiting is reported and
picked up by the next run or by Run now.

Rules:

- An order with an unresolved gun shortage is skipped and its shortages are emailed again (one email).
  That email, and the run summary, carry a **"shortage fixed" link** per order
  (`/admin?fixed=<order>&day=<pickup day>`). Once the order itself is right, the link opens the admin
  page with one button that clears the shortage on the gun's list and starts a live run for just that
  order (`POST /api/manifest/fixed {orders, day, confirm}`). The link itself changes nothing; only
  the button does. The bridge cannot read replies to its emails.
- Sample orders are treated like any other order.
- Third-party carrier (the card's driver matches a Cultivera delivery agent, e.g. Terpene Transit) or
  our own driver and vehicle (matched to Cultivera by name and plate). No match → skipped, with the reason.
- Regular orders: departure is the pickup day at 08:00, arrival the card's delivery date at 17:00
  (`manifest.departure`, `manifest.arrival`). Sample orders (every line a sample): 10:00 for both
  (`manifest.sampleDeparture`, `manifest.sampleArrival`), and a sample card with no delivery date
  arrives 7 days after the pickup day (`manifest.sampleArrivalDays`).
- An in-house driver whose card has no vehicle gets that driver's usual vehicle (`manifest.vehicles`,
  driver name to Cultivera vehicle id), provided it is still an active vehicle.
- Sample order numbers missing inside the day's run of sample orders are listed in the summary (never added).
- "Run now" can be limited to named orders (`orders` in the API, "Only these orders" on /admin). Route: the one saved on the order, else
  "Oleum Labs to <store>, <city> by the most direct route".
- CCRS contact: a blank or invalid store email is filled with `manifest.fallbackEmail`
  (info@oleumlabs.com) before manifesting; a blank store phone is filled with `manifest.fallbackPhone`
  (0000000000). Both are noted in the summary so the store record can be fixed.
  This needs the Hub switch `ccrsUpdateCcrsInfo` (table `cultivera_endpoint_flags`) to be on; while it
  is off, an order with a blank CCRS contact is skipped and the summary says so.
- The invoice email goes to every contact of the store with the manifest, COAs and WCIA link; a store
  with no contact email gets it sent to `manifest.fallbackEmail`.
- One summary email per run (done / failed / skipped with reasons); the same text is on `/admin`.
- If the PC was off at 2:00 pm the run starts when the bridge is back that day and says it was late;
  a run day missed entirely, or a run cut off by a restart, is reported by email.

Record: `data/manifest-runs.json`. Event log rows: `manifest_done`, `manifest_failed`. API:
`GET /api/manifest/status`, `POST /api/manifest/run {mode, day, confirm}`,
`POST /api/settings/manifest {mode, hour, minute}`.

## Morning CCRS manifest check (Mon to Thu, through the Hub)

After an order is manifested, Cultivera uploads the manifest data to the WSLCB's CCRS and CCRS answers
with the official manifest. Sometimes that answer never comes, and someone has to re-submit the CCRS
data. Monday to Thursday at 6:00 am the bridge checks this itself. Switch and settings: `/admin` →
**Morning CCRS manifest check**.

It looks only at the orders the bridge's own manifest run manifested most recently: everything a live
run (the 2:00 pm run, Run now, or a "shortage fixed" link) manifested since the check time on the
previous Monday-to-Thursday, so Monday's check covers Thursday's run. Orders manifested by hand are not
looked at. An order has its CCRS manifest when Cultivera shows the CCRS manifest accepted, or one of
its CCRS submissions was accepted, or the "Official CCRS Manifest" document is on the order, or the
office marked it as received. For an order without one:

- **Re-submit** the CCRS data through the Hub (`cultivera-gateway` → `ccrsSubmitCcrs`, the same call
  as the Hub's Re-submit button), unless one of the following applies.
- **Wait** when the last submission is recent: CCRS is probably still working on it. "Recent" follows
  CCRS's own processing times (`ccrsStats`), between 15 minutes and 4 hours.
- **Leave for a person** when CCRS rejected the manifest (the data has to be fixed first), when the
  CCRS contact details on the order are incomplete, when the order was already re-submitted once (by
  this check or by hand: two submissions with no answer), or when more than `ccrs.maxPerRun` (30)
  orders are missing at once (that looks like a CCRS outage).

Cultivera's record is not always right: the WSLCB sometimes emails the manifest (to `ccrs.inbox`,
info@oleumlabs.com) and Cultivera never records it. That is why an order is re-submitted once only, and
why `/admin` has **Mark as received**: a marked order counts as having its manifest
(`POST /api/ccrs/received {orders, received}`).

Modes (`ccrs.mode`): **preview** (the default) emails what it found and re-submits nothing; **live**
re-submits; **off**. After a live check that re-submitted or is waiting on something, it looks again
`ccrs.recheckMinutes` (90) later, re-submits nothing, and emails which manifests arrived and which are
still missing. One email per check; the same text is on `/admin`. It does not start while a manifest
run is in progress, and it changes nothing else on the order.

Record: `data/ccrs-checks.json`. Event log rows: `ccrs_resubmitted`, `ccrs_resubmit_failed`. API:
`GET /api/ccrs/status`, `POST /api/ccrs/run {mode, confirm, orders}`,
`POST /api/settings/ccrs {mode, hour, minute}`.

## Updating the bridge from GitHub

The code lives in a GitHub repository. The bridge can fetch the latest version itself, so changes
made on the laptop never have to be copied to the warehouse PC by hand.

- `config.json` → `"updates": { "repo": "owner/pickcheck", "branch": "main", "token": "..." }`.
  `token` is a fine-grained GitHub token with **Contents: read** on that repository (needed only
  if the repository is private).
- **Automatic by default.** The bridge checks GitHub every 10 minutes and installs a pending
  update once the gun has been idle for 15 minutes (`"idleMinutes"` to change). Alternatives:
  `"auto": "hour", "autoHour": 3` installs only at that hour; `"auto": "manual"` only via the
  reports page. Either way the reports page still shows the version and offers Update now / Roll back.
- Reports page → **Bridge software** panel shows the running version and whether an update is
  available. **Update now** downloads the latest commit, verifies the new server files load, saves
  the current files under `bridge\backup\previous`, swaps the files in and restarts (about 10
  seconds; picking progress on the gun is kept). **Roll back** restores the saved files.
- Only app code is replaced (`pickcheck.html`, `bridge\*.js`, `*.html`, `*.cmd`, `static\`).
  `config.json`, `data\` and `logs\` are never touched. `bridge\VERSION` records what is installed.
- Workflow from the laptop: edit → `git commit` → `git push`. The warehouse installs it by itself
  at the next idle moment; Update now on the reports page only if you want it sooner.

## Pick tracking and reports

Every action on the gun (order loaded, each scan, rejected scans, counts entered, lines marked
short, order verified) is sent to the bridge with a timestamp and the picker's name, and appended to
`bridge\data\picks-YYYY-MM-DD.csv` (one file per day, opens in Excel). If the gun loses Wi-Fi the
events queue on the gun and send when it reconnects.

- **Reports page:** open `http://<bridge-pc>:8080/reports` on any PC or phone. Shows orders verified,
  units picked, scans, rejected scans and average minutes per order, by day and by order, plus the
  full event log. Today / 7 days / 30 days / custom range, and a Download CSV button.
- **A count needs a scanned label** (switch on `/admin`, config `countNeedsScan`, off until turned on; the gun
  picks a change up within a minute). When on, the gun accepts a typed count for a lot only after a label from
  that lot was scanned on the order (that scan is how it checks the product). Typing the lot number by
  hand does not count as a scan. If a label will not scan, the picker taps **Label won't scan? Ask the
  office** on the gun: the bridge emails the office one message with an **Allow or refuse** button
  (`/reports?override=<id>&k=<key>`), and the gun unlocks that lot within a few seconds of Allow. The
  answer needs the key in the emailed link, so it cannot be given from the gun. Requests are kept in
  `data/overrides.json` and logged (`label_checked`, `override_requested`, `override_allowed`,
  `override_refused`; `count_set` says "label scanned" or "office override"). Lines with no lot
  allocated are not affected. API: `POST /api/override/request`, `GET /api/override`,
  `POST /api/override/decide {id, k, allow}`.
- **Find an order** (top of the reports page, or `/reports?order=16446`): type an order number or part
  of a store name to see everything on file for that order from any date. "Lines" shows how each line
  was confirmed and when (every unit scanned / label scanned then count typed / count typed with NO
  label scanned / declared short); a count typed with no scan is highlighted, because the gun could
  not check the product on that line. "Everything that happened" is the order's full log, including
  Hub, email and manifest actions. API: `GET /api/order-log?q=<order number or store name>`.
- The picker's name comes from `pickerName` in `config.json` and can be changed on the gun's home
  screen (tap Change next to the name).

## Bridge API (used by the gun app and the reports page)

- `GET /rebrand` - the sales team's rebrand photo checklist (page built by `Rebrand Audit\tools\checklist.js --site`;
  ticks are shared and stored in `data/rebrand-state.json` via `GET/POST /api/rebrand`, same sign-in as the pick app)
- `GET /api/health` - bridge and Cultivera session status
- `GET /api/order/15537` - normalized pick list for order 15537
- `GET /api/search?q=155` - order-number suggestions
- `POST /api/events` - `{ "events": [...] }` from the gun; appended to the daily CSV
- `GET /api/picks?from=2026-09-01&to=2026-09-08` - raw events as JSON (`/api/picks.csv` for a CSV download)
- `GET /api/stats?from=...&to=...` - totals, per-day rows and per-order rows for the reports page

## Security notes

- `config.json` holds a Cultivera password in plain text. Keep it on the bridge PC only; it is
  git-ignored. Use a dedicated Cultivera user with the minimum role that can view Fulfillment.
- The bridge serves order data to anyone on the LAN who knows the address. Set `accessKey` if the
  warehouse Wi-Fi is shared with guests.
