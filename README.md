# Phloyd's Fuel Finder

Search every UK petrol station's live prices, filter by brand (Esso, Tesco,
Shell…), and get a phone notification when prices change at the stations you
care about. Prices come from the UK Government **Fuel Finder** API.

- **Web app:** `https://phloyd45.github.io/Phloyds_Fuel_Finder/`
  (GitHub Pages, rebuilt every 30 minutes)
- **Alerts:** a GitHub Actions job checks prices every 30 minutes from 06:00 to 23:00 UK time and
  sends changes as **notifications from the site itself** (web push; turn them on in
  *My alerts → Phone notifications*) and/or through the free **ntfy** app
- **Private:** the station data is encrypted, so only people you give the site
  password to can see prices (the Fuel Finder terms forbid redistributing raw API data)
- **Price history:** every price change at your saved stations and at all stations within
  `history_radius_miles` (default 15) of your alert postcode is recorded on the Oracle
  server (`/home/ubuntu/fuelwatch-data/price_history.json`, kept 400 days). The app shows
  it as a chart per station (📈 History) and can download it as CSV. It's published inside
  the same password-locked bundle, never in this public repo

## Using the app

**Search tab**
- Type a station name, town or postcode, and/or enter a **Near** postcode with a
  radius (or tap 📍 to use your location).
- Tap brand chips to show only those brands. Pick a fuel and sort by cheapest or nearest.
- Tap **☆ Watch** on any station to get alerts for it.
- Tap **🔔 Alert me for this search** to get alerts for every station in that
  area and those brands.

**Trip tab (is the detour worth it?):** enter where you're going from and to, the fuel,
how many litres you'll buy and your car's mpg. It ranks stations near the route (plus any
you pin by name) by total cost: the fuel you buy plus the fuel burned on the detour, at
your discounted price. Road distances come from the free OSRM routing service
(OpenStreetMap); if it's unavailable, distances are estimated and flagged. Pick a vehicle
from your Log and it uses that vehicle's real MPG (last 10 fill-ups), then shows the
journey's fuel and cost (one way or return) at today's prices and at your own recent
pence per mile.

**Log tab (fuel log):** record each fill-up (date, vehicle, miles since the last fill,
amount, litres and optionally the UK Fuels amount or price per litre). It works out PPL,
MPG, pence per mile, the difference to UK Fuels (total and per litre) and UKF pence per
mile, with totals, a vehicle filter and CSV export/import (your spreadsheet's column
names are recognised). Entries are saved on the device and, once you tap *Turn on sync*
and Save, synced through the server's encrypted inbox (`fuelwatch-data/logs.json`), so
they come back on a new phone (*Link another device*). Friends get their own private log.
Difference and Difference PPL follow the spreadsheet: UK Fuels minus pump, so negative means UK
Fuels was cheaper. Import accepts files with or without a header row; Export uses the
spreadsheet layout (UK dates, values in £).

**My fuel discounts** (in *My alerts*): add loyalty discounts as pence off per litre,
a fixed price inc VAT, or a fixed price ex VAT (20% VAT is added), optionally with a
last day for weekly offers. Search, the map
and alerts then use the price you'd actually pay. A switch on the Search tab shows
pump prices instead.

**My alerts tab:** change the area, brands, fuels and the smallest change
worth alerting on, and remove saved stations. Press **Save** when you're done.

Saving writes `watchlist.json` in this repo, so the page needs a GitHub token once
(⚙︎ Settings). Create a
[fine-grained token](https://github.com/settings/personal-access-tokens/new) with
access to **only this repository** and **Contents: Read and write**. The token
stays in your browser only. Without a token, Save shows the text to paste into
`watchlist.json` yourself.

## One-time setup

1. **Phone alerts:** install the ntfy app and subscribe to a hard-to-guess topic,
   e.g. `fuel-7f3k9q2x`. Anyone who knows the name can read it.
2. **Secrets:** go to *Settings → Secrets and variables → Actions → New repository secret*
   and add `FUEL_FINDER_CLIENT_ID`, `FUEL_FINDER_CLIENT_SECRET`, `NTFY_TOPIC` and
   `SITE_PASSWORD` (the password friends and family type to open the app).
   Without `SITE_PASSWORD` the app is published with no price data.
3. **Pages:** go to *Settings → Pages → Build and deployment → Source* and choose
   **GitHub Actions**.
4. **Run it:** go to *Actions → Check fuel prices → Run workflow* (mode `check`). After a
   minute the web app is live. Use mode `test-alert` to check notifications reach your phone.

## watchlist.json

```json
{
  "postcode": "LS1 1AA",       // centre of the alert area
  "radius_miles": 5,
  "area_alerts": true,         // false = only alert on saved stations
  "brands": ["Esso", "Tesco"], // [] = every brand in the area
  "stations": [],              // node_ids that are always watched
  "fuels": ["E10"],      // [] = every fuel
  "min_change_pence": 0.1,
  "discounts": [                // what you actually pay; the best matching rule wins
    {"brand": "Shell", "fuel": "*", "type": "off", "pence": 1},
    {"brand": "Esso", "fuel": "E10", "type": "off", "pence": 2},
    {"brand": "Esso", "fuel": "B7_STANDARD", "type": "price_ex", "pence": 137.21, "until": "2026-12-04"}
  ]
}
```

## Running locally

```bash
export FUEL_FINDER_CLIENT_ID=... FUEL_FINDER_CLIENT_SECRET=... NTFY_TOPIC=...
python3 fuelwatch.py --list            # what's being watched
python3 fuelwatch.py --site public     # check prices + build the app into ./public
```

Needs Python 3.11 or newer. It has no other dependencies.

## Friends

Friends can manage their own alerts without your GitHub token:

1. In **My alerts → Friends**, add a name and tap **Save**. Copy the invite link it
   shows (it's shown once; 🔗 makes a new one and cancels the old).
2. Send them the link **and** the site password. They install ntfy, pick their own topic,
   open the link, set their area, brands, fuels, stations and discounts, and tap **Save**.
3. Their save is encrypted to the Oracle server's inbox key (ECDH P-256 + AES-GCM) and
   posted to a private ntfy topic. Each run, the server applies saves whose personal key
   matches the fingerprint in `watchlist.json`, then sends that friend's alerts to their
   own topic. Settings live on the server (`/home/ubuntu/fuelwatch-data/profiles.json`),
   never in this repo; the repo holds only each friend's name and key fingerprint.

Removing a friend (✕) and tapping Save stops their alerts on the next run.

## Web push notifications

`webpush.py` sends standard Web Push messages (VAPID + aes128gcm) using the
`python3-cryptography` package, which the workflow installs on the server if needed.
The signing key is created on the Oracle server (`/home/ubuntu/fuelwatch-data/vapid_private.pem`)
and never leaves it; only the public key goes into the web app. Devices you turn on
are listed under `push` in `watchlist.json`. On Android it works in Chrome straight from
the site. On iPhone, add the site to the Home Screen first.

## Where it runs

gov.uk refuses requests from GitHub's own servers, so the workflow runs on a
self-hosted runner on an Oracle Cloud *Always Free* VM in London
(`runs-on: self-hosted`). If that server is off, checks pause until it's back.

To change the site password, update the `SITE_PASSWORD` secret and run the
workflow. Everyone then needs the new password, and can use ⚙︎ → *Lock this device*
to forget the old one.

## Notes

- `watchlist.json` is public because the repo is public, and that includes your alert postcode.

- GitHub pauses scheduled workflows after 60 days with no repo activity. If that
  happens, re-enable it on the Actions tab. Saving alerts from the app also counts as activity.
- The first time a station is watched, its price is recorded quietly. Alerts start from the next change.
