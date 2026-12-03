#!/usr/bin/env python3
"""Fuel price watcher for the UK Government Fuel Finder API.

Watches the stations listed in watchlist.json (edited from the web app, or by
hand) and sends a phone notification via ntfy.sh when a watched price changes.
It also builds the data file the web app uses to search every UK station.

Usage:
    python fuelwatch.py                    # check prices, alert on changes, save state
    python fuelwatch.py --site public      # ...and also write the web app into ./public
    python fuelwatch.py --list             # list watched stations + prices (no alerts)
    python fuelwatch.py --test-alert       # send a test notification

Credentials come from environment variables:
    FUEL_FINDER_CLIENT_ID, FUEL_FINDER_CLIENT_SECRET, NTFY_TOPIC
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WATCHLIST_PATH = ROOT / "watchlist.json"
# Price state and history live outside the public repo (on the runner) when FUELWATCH_DATA_DIR is set.
DATA_DIR = Path(os.environ.get("FUELWATCH_DATA_DIR") or ROOT / "data")
STATE_PATH = DATA_DIR / "state.json"
HISTORY_PATH = DATA_DIR / "history.csv"            # log of alerted changes
PRICE_HISTORY_PATH = DATA_DIR / "price_history.json"  # every price change for stations near you
HISTORY_KEEP_DAYS = 400
# Must match the PBKDF2 iteration count in site/app.js.
SITE_KDF_ITERATIONS = 200_000
SITE_SRC = ROOT / "site"

API_BASE = os.environ.get("FUEL_FINDER_API_BASE", "https://www.fuel-finder.service.gov.uk/api/v1")
POSTCODE_API = os.environ.get("POSTCODE_API_BASE", "https://api.postcodes.io")
NTFY_BASE = os.environ.get("NTFY_BASE", "https://ntfy.sh")
USER_AGENT = "Mozilla/5.0 (compatible; PhloydsFuelFinder/2.0; +https://github.com/Phloyd45/Phloyds_Fuel_Finder)"

DEFAULT_WATCHLIST = {
    "postcode": "",
    "radius_miles": 5,
    "area_alerts": True,
    "brands": [],
    "stations": [],
    "fuels": ["E10"],
    "min_change_pence": 0.1,
    "discounts": [],
    "history_radius_miles": 15,
}

# Friendly names for the fuel codes the API returns. Unknown codes are shown as-is.
FUEL_NAMES = {
    "E10": "Petrol (E10)",
    "E5": "Premium petrol (E5)",
    "B7": "Diesel (B7)",
    "B7_STANDARD": "Diesel (B7)",
    "B7_PREMIUM": "Premium diesel",
    "SDV": "Premium diesel",
    "B10": "Diesel (B10)",
    "HVO": "HVO diesel",
}


# --------------------------------------------------------------------------- HTTP

def _request(method: str, url: str, *, body: dict | None = None, headers: dict | None = None,
             data: bytes | None = None, retries: int = 3, timeout: int = 60):
    hdrs = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    if body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    last_err: Exception | None = None
    for attempt in range(retries):
        # The API allows 100 requests a minute and one at a time; stay comfortably under it.
        gap = time.monotonic() - _request.last
        if gap < 0.7:
            time.sleep(0.7 - gap)
        _request.last = time.monotonic()
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw and raw.strip()[:1] in (b"{", b"[") else raw)
        except urllib.error.HTTPError as e:
            if e.code == 429 or e.code >= 500:
                wait = int(e.headers.get("Retry-After") or 0) or 2 ** (attempt + 1)
                last_err = e
                time.sleep(min(wait, 30))
                continue
            return e.code, e.read()
        except (urllib.error.URLError, TimeoutError) as e:
            last_err = e
            time.sleep(2 ** (attempt + 1))
    raise RuntimeError(f"{method} {url} failed after {retries} attempts: {last_err}")


_request.last = 0.0


def _unwrap(payload):
    """The API sometimes wraps results in {"data": ...}."""
    if isinstance(payload, dict) and "data" in payload:
        return payload["data"]
    return payload


# --------------------------------------------------------------------------- Fuel Finder API

class FuelFinder:
    def __init__(self, client_id: str, client_secret: str):
        self.client_id = client_id
        self.client_secret = client_secret
        self.token: str | None = None

    def _auth(self) -> str:
        if self.token:
            return self.token
        url = f"{API_BASE}/oauth/generate_access_token"
        # The developer portal documents a form-encoded client-credentials request;
        # the JSON body is what earlier versions of the API accepted, kept as a fallback.
        form = urllib.parse.urlencode({
            "grant_type": "client_credentials", "client_id": self.client_id,
            "client_secret": self.client_secret, "scope": "fuelfinder.read",
        }).encode()
        attempts = []
        status, payload = _request("POST", url, data=form,
                                   headers={"Content-Type": "application/x-www-form-urlencoded"})
        attempts.append(f"form={status}")
        if status != 200:
            status, payload = _request("POST", url, body={"client_id": self.client_id,
                                                          "client_secret": self.client_secret})
            attempts.append(f"json={status}")
        if status != 200:
            hint = (" The server refused the request: if the same ID/secret work from your own PC,"
                    " this machine's network is probably being blocked.") if status == 403 else ""
            raise RuntimeError(f"Fuel Finder login failed ({', '.join(attempts)}): {payload!r}"[:400] + hint)
        print(f"Logged in to Fuel Finder ({attempts[-1].split('=')[0]} request).")
        self.token = _unwrap(payload)["access_token"]
        return self.token

    def _get_all_batches(self, path: str) -> list[dict]:
        """Fetch every 500-record batch until the API runs out (404 or empty)."""
        results: list[dict] = []
        batch = 1
        while True:
            url = f"{API_BASE}{path}?" + urllib.parse.urlencode({"batch-number": batch})
            status, payload = _request("GET", url, headers={"Authorization": f"Bearer {self._auth()}"})
            if status == 404:
                break
            if status == 401:
                self.token = None  # token expired mid-run; retry this batch once with a new one
                status, payload = _request("GET", url, headers={"Authorization": f"Bearer {self._auth()}"})
            if status != 200:
                raise RuntimeError(f"GET {path} batch {batch} failed (HTTP {status}): {payload!r}"[:400])
            items = _unwrap(payload) or []
            if not isinstance(items, list):
                raise RuntimeError(f"Unexpected response shape from {path}: {str(payload)[:300]}")
            results.extend(items)
            if len(items) < 500:
                break
            batch += 1
        return results

    def stations(self) -> list[dict]:
        return self._get_all_batches("/pfs")

    def prices(self) -> list[dict]:
        return self._get_all_batches("/pfs/fuel-prices")


# --------------------------------------------------------------------------- helpers

def load_watchlist() -> dict:
    wl = dict(DEFAULT_WATCHLIST)
    if WATCHLIST_PATH.exists():
        wl.update(json.loads(WATCHLIST_PATH.read_text()))
    return wl


def norm(s: str | None) -> str:
    """Normalise a brand/name for matching: 'Sainsbury's' -> 'sainsburys'."""
    return re.sub(r"[^a-z0-9]", "", (s or "").casefold())


def postcode_to_latlon(postcode: str) -> tuple[float, float]:
    pc = urllib.parse.quote(postcode.strip())
    status, payload = _request("GET", f"{POSTCODE_API}/postcodes/{pc}")
    if status != 200:
        raise RuntimeError(f"Couldn't look up postcode {postcode!r} (HTTP {status})")
    r = payload["result"]
    return r["latitude"], r["longitude"]


def miles_between(lat1, lon1, lat2, lon2) -> float:
    r = 3958.8
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def to_pence(raw) -> float | None:
    """Prices arrive as strings like "0139.9000". A few forecourts report pounds (1.399)."""
    if raw in (None, ""):
        return None
    try:
        p = float(raw)
    except (TypeError, ValueError):
        return None
    if p <= 0:
        return None
    if p < 10:  # looks like pounds
        p *= 100
    return round(p, 1)


def fuel_name(code: str) -> str:
    return FUEL_NAMES.get(code.upper(), code)


KEEP_UPPER = {"JET", "EG", "UK", "BP"}
STREET_ABBR = {"ST", "RD", "DR", "LN", "SQ", "CT", "PL", "CL", "GR", "GDNS", "CRES", "MT", "NR"}


def nice_case(s: str) -> str:
    if not s:
        return s
    if s.isupper() or s.islower():
        # Keep acronyms (BP, MFG, JET) and road numbers (M40, A41) in capitals; title-case the rest.
        def keep(w):
            if w.upper() in STREET_ABBR:
                return False
            return any(ch.isdigit() for ch in w) or (w.isalpha() and len(w) <= 3 and
                                                      (not set(w.upper()) & set("AEIOU") or w.upper() in KEEP_UPPER))
        return " ".join(w.upper() if keep(w) else w.capitalize() for w in s.split())
    return s


def station_label(st: dict) -> str:
    loc = st.get("location") or {}
    brand = nice_case(st.get("brand_name") or "")
    name = nice_case(st.get("trading_name") or st.get("node_id"))
    town = nice_case(loc.get("city") or "")
    label = name if (not brand or norm(brand) in norm(name)) else f"{brand} {name}"
    return f"{label}{', ' + town if town else ''}"


def brand_matches(st: dict, brands: list[str]) -> bool:
    b = norm(st.get("brand_name")) or norm(st.get("trading_name"))
    return any(norm(want) and (b == norm(want) or b.startswith(norm(want))) for want in brands)


def history_scope(wl: dict, all_stations: list[dict], others: list[dict] | None = None) -> set[str]:
    """Stations whose prices are recorded: saved ones plus all within history_radius_miles of the
    postcode, for you and for each friend's settings in `others`."""
    radius = float(wl.get("history_radius_miles", 15) or 0)
    ids: set[str] = set()
    for s in [wl, *(others or [])]:
        ids |= set(s.get("stations") or [])
        if not radius or not ((s.get("postcode") or "").strip() or s.get("latitude") is not None):
            continue
        lat, lon = s.get("latitude"), s.get("longitude")
        if lat is None or lon is None:
            try:
                lat, lon = postcode_to_latlon(s["postcode"])
            except RuntimeError:
                continue
        for st in all_stations:
            loc = st.get("location") or {}
            try:
                if miles_between(lat, lon, float(loc["latitude"]), float(loc["longitude"])) <= radius:
                    ids.add(st["node_id"])
            except (KeyError, TypeError, ValueError):
                continue
    return ids


def record_price_history(scope: set[str], price_rows: list[dict], now: str) -> dict:
    """Append each in-scope price that differs from the last one recorded. Returns the history.

    Stored as {node_id: {fuel: [[timestamp, pence], ...]}}; the timestamp is when the
    station says the price changed (falling back to when we first saw it).
    """
    hist = json.loads(PRICE_HISTORY_PATH.read_text()) if PRICE_HISTORY_PATH.exists() else {}
    current = parse_prices(price_rows, only=dict.fromkeys(scope))
    added = 0
    for nid, fuels in current.items():
        for code, info in fuels.items():
            series = hist.setdefault(nid, {}).setdefault(code, [])
            if series and series[-1][1] == info["pence"]:
                continue
            ts = (info["updated"] or now)[:16]
            if series and ts <= series[-1][0]:
                ts = now[:16]  # station re-used an older timestamp; record when we saw the change
            series.append([ts, info["pence"]])
            added += 1
    cutoff = (datetime.now(timezone.utc).timestamp() - HISTORY_KEEP_DAYS * 86400)
    cutoff_iso = datetime.fromtimestamp(cutoff, timezone.utc).isoformat()[:16]
    for fuels in hist.values():
        for code in list(fuels):
            pts = fuels[code]
            keep = [p for p in pts if p[0] >= cutoff_iso]
            # keep the last older point so the line still starts at the right price
            older = [p for p in pts if p[0] < cutoff_iso]
            fuels[code] = (older[-1:] + keep) if older else keep
    PRICE_HISTORY_PATH.parent.mkdir(parents=True, exist_ok=True)
    PRICE_HISTORY_PATH.write_text(json.dumps(hist, separators=(",", ":")))
    print(f"Price history: {len(scope)} stations in scope, {added} new price points.")
    return hist


def select_stations(wl: dict, all_stations: list[dict]) -> dict[str, dict]:
    """Return {node_id: station} for the stations to watch.

    A station is watched if it's in the saved `stations` list, or if area alerts are on
    and it's within `radius_miles` of `postcode` (and matches `brands`, if any are set).
    """
    saved = set(wl.get("stations") or [])
    use_area = bool(wl.get("area_alerts")) and bool((wl.get("postcode") or "").strip() or wl.get("latitude"))
    lat = lon = None
    if use_area:
        lat, lon = wl.get("latitude"), wl.get("longitude")
        if lat is None or lon is None:
            lat, lon = postcode_to_latlon(wl["postcode"])
    brands = [b for b in (wl.get("brands") or []) if b]

    chosen: dict[str, dict] = {}
    for st in all_stations:
        if st.get("permanent_closure"):
            continue
        loc = st.get("location") or {}
        try:
            slat, slon = float(loc["latitude"]), float(loc["longitude"])
        except (KeyError, TypeError, ValueError):
            slat = slon = None
        dist = miles_between(lat, lon, slat, slon) if (use_area and slat is not None) else None
        in_area = dist is not None and dist <= float(wl.get("radius_miles") or 0) and (not brands or brand_matches(st, brands))
        if st["node_id"] in saved or in_area:
            chosen[st["node_id"]] = {**st, "_miles": None if dist is None else round(dist, 1)}
    return chosen


def parse_prices(price_rows: list[dict], fuels: list[str] | None = None,
                 only: dict | None = None) -> dict[str, dict[str, dict]]:
    """Return {node_id: {fuel_code: {"pence": x, "updated": ts}}}."""
    wanted = {f.upper() for f in (fuels or [])}
    out: dict[str, dict[str, dict]] = {}
    for row in price_rows:
        nid = row.get("node_id")
        if not nid or (only is not None and nid not in only):
            continue
        for fp in row.get("fuel_prices") or []:
            code = (fp.get("fuel_type") or "").upper()
            if not code or (wanted and code not in wanted):
                continue
            pence = to_pence(fp.get("price"))
            if pence is None:
                continue
            out.setdefault(nid, {})[code] = {
                "pence": pence,
                "updated": fp.get("price_change_effective_timestamp") or fp.get("price_last_updated"),
            }
    return out


def diff_prices(old: dict, new: dict, min_change: float) -> list[dict]:
    changes = []
    for nid, fuels in new.items():
        for code, info in fuels.items():
            before = (old.get(nid) or {}).get(code, {}).get("pence")
            if before is None:
                continue  # first time we've seen it: record, don't alert
            delta = round(info["pence"] - before, 1)
            if abs(delta) >= min_change:
                changes.append({"node_id": nid, "fuel": code, "old": before, "new": info["pence"], "delta": delta})
    return changes


def send_ntfy(topic: str, title: str, message: str, *, tags: str = "fuelpump", priority: str = "default",
              click: str | None = None):
    headers = {"Title": title.encode("ascii", "ignore").decode(), "Tags": tags,
               "Priority": priority, "Content-Type": "text/plain; charset=utf-8"}
    if click:
        headers["Click"] = click
    status, payload = _request("POST", f"{NTFY_BASE}/{urllib.parse.quote(topic)}",
                               data=message.encode(), headers=headers)
    if status != 200:
        raise RuntimeError(f"ntfy send failed (HTTP {status}): {payload!r}"[:300])


class Notifier:
    """Sends each alert to ntfy (if NTFY_TOPIC is set) and as web push to every device saved in the app."""

    def __init__(self, topic: str, wl: dict, site_url: str | None):
        self.topic = topic
        self.site_url = site_url
        self.subs = [s for s in (wl.get("push") or []) if s.get("endpoint") and s.get("keys")]
        self.vapid = None
        self.dead_path = DATA_DIR / "push_dead.json"
        try:
            import webpush
            self._webpush = webpush
            self.vapid = webpush.Vapid(DATA_DIR / "vapid_private.pem")
        except ImportError:
            print("WARNING: python3-cryptography isn't installed, so web push notifications are off.")
        except Exception as e:  # never let push problems stop price checks
            print(f"WARNING: web push unavailable: {e}")

    @property
    def public_key(self) -> str:
        return self.vapid.public_key if self.vapid else ""

    def send(self, title: str, body: str, *, tags: str = "fuelpump") -> int:
        sent = 0
        if self.topic:
            send_ntfy(self.topic, title, body, tags=tags, click=self.site_url)
            sent += 1
        if self.vapid and self.subs:
            dead = set(json.loads(self.dead_path.read_text())) if self.dead_path.exists() else set()
            message = {"title": title, "body": body[:1500], "url": self.site_url or "./"}
            for sub in self.subs:
                if sub["endpoint"] in dead:
                    continue
                try:
                    status = self._webpush.send(self.vapid, sub, message, self.site_url or "mailto:fuelwatch@example.invalid")
                except Exception as e:
                    print(f"Web push to {sub.get('device', 'a device')} failed: {e}")
                    continue
                if status in (404, 410):
                    print(f"Web push: {sub.get('device', 'a device')} has unsubscribed; skipping it from now on.")
                    dead.add(sub["endpoint"])
                elif status >= 300:
                    print(f"Web push to {sub.get('device', 'a device')} failed (HTTP {status}).")
                else:
                    sent += 1
            self.dead_path.parent.mkdir(parents=True, exist_ok=True)
            self.dead_path.write_text(json.dumps(sorted(dead)))
        if not sent:
            print("(No notification channels set up, so nothing was sent.)")
        return sent


def _miles_txt(st: dict) -> str:
    return f" ({st['_miles']} mi)" if st.get("_miles") is not None else ""


VAT_PERCENT = 20  # UK standard rate on road fuel
STALE_DAYS = 14  # prices unchanged this long are flagged as possibly out of date (matches site/app.js)


def price_age_days(ts: str | None) -> float | None:
    if not ts:
        return None
    try:
        t = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - t).total_seconds() / 86400


def uk_today() -> str:
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("Europe/London")).date().isoformat()
    except Exception:
        return datetime.now(timezone.utc).date().isoformat()


def your_price(st: dict, code: str, pence: float, rules: list[dict], today: str) -> float:
    """Price after your loyalty discounts. Rules don't stack: the best one that applies wins.

    A rule is {"brand", "fuel" ("*" = all), "type": "off" (pence off) | "price" (fixed p/litre inc VAT)
    | "price_ex" (fixed p/litre before VAT; "vat" percent added, default 20), "pence",
    "until" (optional last day, YYYY-MM-DD)}.
    """
    best = pence
    for r in rules or []:
        try:
            amount = float(r.get("pence"))
        except (TypeError, ValueError):
            continue
        if r.get("until") and str(r["until"]) < today:
            continue
        if (r.get("fuel") or "*").upper() not in ("*", code.upper()):
            continue
        if not brand_matches(st, [r.get("brand") or ""]):
            continue
        kind = r.get("type")
        if kind == "price_ex":
            offer = amount * (1 + float(r.get("vat", VAT_PERCENT)) / 100)
        elif kind == "price":
            offer = amount
        else:
            offer = pence - amount
        best = min(best, offer)
    return round(best, 1)


def build_alert(changes: list[dict], watched: dict, prices: dict,
                rules: list[dict] | None = None) -> tuple[str, str, str]:
    ups = sum(c["delta"] > 0 for c in changes)
    downs = len(changes) - ups
    bits = [f"{downs} down"] * bool(downs) + [f"{ups} up"] * bool(ups)
    title = f"Fuel prices changed: {', '.join(bits)}"
    today = uk_today()
    lines = []
    for c in sorted(changes, key=lambda c: (c["fuel"], c["new"])):
        arrow = "▼" if c["delta"] < 0 else "▲"
        st = watched[c["node_id"]]
        mine = your_price(st, c["fuel"], c["new"], rules, today)
        yours = f", you pay {mine:.1f}p" if mine != c["new"] else ""
        lines.append(f"{arrow} {fuel_name(c['fuel'])}: {c['old']:.1f}p → {c['new']:.1f}p "
                     f"({c['delta']:+.1f}p{yours}) at {station_label(st)}{_miles_txt(st)}")
    for code in sorted({c["fuel"] for c in changes}):
        best = min(((your_price(watched[nid], code, p[code]["pence"], rules, today), nid)
                    for nid, p in prices.items() if code in p), default=None)
        if best:
            pump = prices[best[1]][code]["pence"]
            note = f" (pump {pump:.1f}p)" if pump != best[0] else ""
            age = price_age_days(prices[best[1]][code].get("updated"))
            warn = (f" ⚠ Not updated for {int(age)} days, so it may be out of date."
                    if age is not None and age >= STALE_DAYS else "")
            lines.append(f"Cheapest {fuel_name(code)} for you: {best[0]:.1f}p{note} at {station_label(watched[best[1]])}.{warn}")
    tags = ("chart_with_downwards_trend" if downs and not ups
            else "chart_with_upwards_trend" if ups and not downs else "fuelpump")
    return title, "\n".join(lines), tags


def append_history(rows: list[dict], watched: dict, now: str, path: Path | None = None):
    path = path or HISTORY_PATH
    new_file = not path.exists()
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", newline="") as f:
        w = csv.writer(f)
        if new_file:
            w.writerow(["checked_at", "node_id", "station", "fuel", "old_pence", "new_pence", "change_pence"])
        for c in rows:
            w.writerow([now, c["node_id"], station_label(watched[c["node_id"]]), c["fuel"],
                        c.get("old", ""), c["new"], c.get("delta", "")])


def print_table(watched: dict, prices: dict):
    codes = sorted({code for p in prices.values() for code in p})
    if not watched:
        print("No stations are being watched. Set a postcode or save stations in the app.")
        return
    print(f"{len(watched)} stations. Fuel codes seen: {', '.join(codes) or 'none'}\n")
    header = f"{'node_id':<66} {'miles':>5}  {'station':<44}" + "".join(f"{c:>12}" for c in codes)
    print(header)
    print("-" * len(header))
    for nid, st in sorted(watched.items(), key=lambda kv: (kv[1]["_miles"] is None, kv[1]["_miles"] or 0)):
        row = f"{nid:<66} {'' if st['_miles'] is None else st['_miles']:>5}  {station_label(st)[:44]:<44}"
        for c in codes:
            p = prices.get(nid, {}).get(c)
            row += f"{(f'{p['pence']:.1f}p' if p else '-'):>12}"
        print(row)


# --------------------------------------------------------------------------- web app data

def build_site(out_dir: Path, all_stations: list[dict], price_rows: list[dict], wl: dict, now: str,
               vapid_public_key: str = "", history: dict | None = None, inbox=None,
               profiles: dict | None = None):
    """Copy the web app into out_dir and write its (encrypted) station data."""
    if out_dir.exists():
        shutil.rmtree(out_dir)
    shutil.copytree(SITE_SRC, out_dir)
    # Cache-bust: tag app.js/style.css with a hash of the site code, so a browser never pairs
    # a new page with an old cached script (GitHub Pages lets browsers cache files for 10 minutes).
    import hashlib
    version = hashlib.sha1(b"".join(f.read_bytes() for f in sorted(SITE_SRC.rglob("*")) if f.is_file())).hexdigest()[:10]
    index = out_dir / "index.html"
    html = index.read_text()
    for name in ("app.js", "history.js", "friends.js", "trip.js", "log.js", "style.css"):
        html = html.replace(f'"{name}"', f'"{name}?v={version}"')
    index.write_text(html)
    prices = parse_prices(price_rows)
    rows = []
    for st in all_stations:
        if st.get("permanent_closure"):
            continue
        loc = st.get("location") or {}
        try:
            lat, lon = round(float(loc["latitude"]), 5), round(float(loc["longitude"]), 5)
        except (KeyError, TypeError, ValueError):
            lat = lon = None
        addr = ", ".join(nice_case(x) for x in (loc.get("address_line_1"), loc.get("address_line_2")) if x)
        row = {
            "i": st["node_id"],
            "n": nice_case(st.get("trading_name") or ""),
            "b": nice_case(st.get("brand_name") or ""),
            "a": addr,
            "t": nice_case(loc.get("city") or ""),
            "p": (loc.get("postcode") or "").upper(),
            "y": lat, "x": lon,
            "f": {c: [v["pence"], (v["updated"] or "")[:16]] for c, v in prices.get(st["node_id"], {}).items()},
        }
        if st.get("temporary_closure"):
            row["c"] = 1
        if st.get("is_motorway_service_station"):
            row["m"] = 1
        if st.get("is_supermarket_service_station"):
            row["s"] = 1
        rows.append(row)
    data_dir = out_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    meta = {
        "generated_at": now,
        "repo": os.environ.get("GITHUB_REPOSITORY", ""),
        "branch": os.environ.get("GITHUB_REF_NAME", "main"),
        "fuel_names": FUEL_NAMES,
        "vapid_public_key": vapid_public_key,
    }
    (data_dir / "meta.json").write_text(json.dumps(meta))
    password = os.environ.get("SITE_PASSWORD", "")
    if password:
        # Encrypt so the public page never holds the raw dataset; the app decrypts it in the browser.
        # Format: OpenSSL "Salted__" + salt + AES-256-CBC(gzip(json)), key/IV from PBKDF2-SHA256.
        locked_meta = dict(meta)
        sealed_profiles = {}
        if inbox is not None:
            import friends
            locked_meta.update(inbox_topic=inbox.topic, inbox_key=inbox.public_key, ntfy_base=NTFY_BASE,
                               friends_status=friends.public_status(profiles or {}))
            sealed_profiles = {pid: friends.sealed_copy(p) for pid, p in (profiles or {}).items()}
        sealed_logs = friends.sealed_logs(DATA_DIR) if inbox is not None else {}
        bundle = {"meta": locked_meta, "stations": rows, "history": history or {}, "profiles": sealed_profiles,
                  "logs": sealed_logs}
        packed = gzip.compress(json.dumps(bundle, separators=(",", ":")).encode(), 9)
        enc = subprocess.run(
            ["openssl", "enc", "-aes-256-cbc", "-salt", "-pbkdf2", "-md", "sha256",
             "-iter", str(SITE_KDF_ITERATIONS), "-pass", "env:SITE_PASSWORD"],
            input=packed, capture_output=True, check=True,
        ).stdout
        (data_dir / "stations.enc").write_bytes(enc)
    else:
        print("WARNING: SITE_PASSWORD is not set, so station data was NOT published to the web app.")
    (data_dir / "watchlist.json").write_text(json.dumps(wl, indent=2))
    with_prices = sum(1 for r in rows if r["f"])
    codes: dict[str, int] = {}
    brands: dict[str, int] = {}
    for r in rows:
        for c in r["f"]:
            codes[c] = codes.get(c, 0) + 1
        if r["b"]:
            brands[r["b"]] = brands.get(r["b"], 0) + 1
    top = ", ".join(f"{b} {n}" for b, n in sorted(brands.items(), key=lambda kv: -kv[1])[:12])
    print(f"Web app written to {out_dir} ({len(rows)} stations, {with_prices} with prices).")
    print(f"  Fuel codes: {', '.join(f'{c} {n}' for c, n in sorted(codes.items(), key=lambda kv: -kv[1]))}")
    print(f"  Top brands: {top}")


# --------------------------------------------------------------------------- main

def run_check(wl: dict, watched: dict, price_rows: list[dict], notifier: Notifier, now: str,
              state_path: Path | None = None, log_path: Path | None = None):
    state_path = state_path or STATE_PATH
    prices = parse_prices(price_rows, wl.get("fuels"), only=watched)
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    old_prices = state.get("prices", {})
    changes = diff_prices(old_prices, prices, float(wl.get("min_change_pence") or 0.1))

    new_rows = [{"node_id": n, "fuel": f, "new": i["pence"]}
                for n, fs in prices.items() for f, i in fs.items() if f not in (old_prices.get(n) or {})]
    if new_rows:
        append_history(new_rows, watched, now, log_path)
        print(f"Started watching {len(new_rows)} new prices.")
    if not old_prices and watched:
        notifier.send("Fuel watcher is running",
                      f"Watching {len(watched)} stations. You'll get an alert when a price changes.")

    if changes:
        append_history(changes, watched, now, log_path)
        title, body, tags = build_alert(changes, watched, prices, wl.get("discounts"))
        print(title + "\n" + body)
        notifier.send(title, body, tags=tags)
    elif old_prices:
        print(f"No changes across {len(watched)} watched stations.")

    # Only keep prices for stations still being watched, so removing a station stops its alerts.
    merged = {n: {**(old_prices.get(n) or {}), **(prices.get(n) or {})} for n in watched}
    merged = {n: v for n, v in merged.items() if v}
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps({
        "stations": {n: {"label": station_label(s), "miles": s["_miles"]} for n, s in watched.items()},
        "prices": merged,
    }, indent=1, sort_keys=True) + "\n")


def run_friend_check(pid: str, prof: dict, all_stations: list[dict], price_rows: list[dict], now: str,
                     site_url: str | None):
    """Check prices for one friend's settings and send their alerts to their own ntfy topic."""
    settings = prof["settings"]
    name = prof.get("name") or pid
    if not prof.get("ntfy"):
        print(f"Friends: {name} hasn't set an ntfy topic yet, so no alerts.")
        return
    watched = select_stations(settings, all_stations)
    if not watched:
        print(f"Friends: nothing to watch for {name} yet.")
        return
    print(f"Friends: checking {len(watched)} stations for {name}.")
    folder = DATA_DIR / "profiles" / pid
    run_check(settings, watched, price_rows, Notifier(prof["ntfy"], {}, site_url), now,
              state_path=folder / "state.json", log_path=folder / "history.csv")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--list", action="store_true", help="list watched stations and prices; no alerts or saving")
    ap.add_argument("--test-alert", action="store_true", help="send a test notification to every channel and exit")
    ap.add_argument("--site", metavar="DIR", help="also build the web app into DIR")
    ap.add_argument("--site-url", help="link to open when an alert is tapped")
    args = ap.parse_args()

    wl = load_watchlist()
    notifier = Notifier(os.environ.get("NTFY_TOPIC", ""), wl, args.site_url)
    if args.test_alert:
        n = notifier.send("Fuel watcher test", "If you can read this, alerts are working.")
        print(f"Test alert sent to {n} channel(s): ntfy={'yes' if notifier.topic else 'no'}, "
              f"web push devices={len(notifier.subs)}.")
        return 0

    cid, secret = os.environ.get("FUEL_FINDER_CLIENT_ID"), os.environ.get("FUEL_FINDER_CLIENT_SECRET")
    if not cid or not secret:
        sys.exit("Set FUEL_FINDER_CLIENT_ID and FUEL_FINDER_CLIENT_SECRET.")

    api = FuelFinder(cid, secret)
    all_stations = api.stations()
    price_rows = api.prices()
    watched = select_stations(wl, all_stations)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    if args.list:
        print_table(watched, parse_prices(price_rows, wl.get("fuels"), only=watched))
    elif not watched:
        print("Nothing to watch yet: set a postcode or save some stations in the app.")
    else:
        run_check(wl, watched, price_rows, notifier, now)

    inbox, profiles = None, {}
    if not args.list:
        try:
            import friends
            inbox = friends.Inbox(DATA_DIR)
            profiles = friends.sync(wl, inbox, NTFY_BASE, DATA_DIR)
        except ImportError:
            print("WARNING: python3-cryptography isn't installed, so friends' alerts are off.")
        except Exception as e:
            print(f"WARNING: friends' alerts unavailable this run: {e}")
        for pid, prof in profiles.items():
            try:
                run_friend_check(pid, prof, all_stations, price_rows, now, args.site_url)
            except Exception as e:  # one friend's problem must never stop anyone else's alerts
                print(f"WARNING: alerts for {prof.get('name', pid)} failed: {e}")

    history = None
    if not args.list:
        try:
            others = [p["settings"] for p in profiles.values()]
            history = record_price_history(history_scope(wl, all_stations, others), price_rows, now)
        except Exception as e:  # history is a nice-to-have; never let it stop alerts
            print(f"WARNING: couldn't update price history: {e}")
    if args.site:
        build_site(Path(args.site).resolve(), all_stations, price_rows, wl, now, notifier.public_key, history,
                   inbox, profiles)
    return 0


if __name__ == "__main__":
    sys.exit(main())
