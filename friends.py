"""Friend profiles: friends manage their own alerts from the web app without a GitHub token.

How it works
- The owner adds a friend in the app. That creates a random personal key; only its SHA-256
  fingerprint goes into watchlist.json ("friends": [{"id", "name", "key_hash", "added"}]).
  The friend gets an invite link containing the key.
- When a friend saves, the app encrypts {id, key, ts, ntfy, settings} to this server's inbox
  public key (ECDH P-256 + HKDF-SHA256 + AES-256-GCM, gzip inside) and posts it to a private
  ntfy "inbox" topic. Only this server can read it.
- Each run, sync() reads the inbox, accepts messages whose key matches a friend's fingerprint,
  and stores that friend's profile on the server (never in the public repo).
- The server publishes each profile back, encrypted with a key derived from the friend's own
  personal key, so the friend's app can restore their settings on another device.

Needs the `cryptography` package (Ubuntu: python3-cryptography).
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

INBOX_INFO = b"fuelwatch inbox v1"      # must match site/friends.js
PROFILE_INFO = b"fuelwatch profile v1"  # must match site/friends.js
MAX_STATIONS = 40
TOPIC_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64u_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def key_hash(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def _hkdf(ikm: bytes, info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(ikm)


class Inbox:
    """The server's private inbox: an ECDH key pair plus a random ntfy topic name."""

    def __init__(self, data_dir: Path):
        data_dir.mkdir(parents=True, exist_ok=True)
        key_path = data_dir / "inbox_private.pem"
        if key_path.exists():
            self.key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
        else:
            self.key = ec.generate_private_key(ec.SECP256R1())
            key_path.write_bytes(self.key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
            os.chmod(key_path, 0o600)
        cfg_path = data_dir / "inbox.json"
        cfg = json.loads(cfg_path.read_text()) if cfg_path.exists() else {}
        if not cfg.get("topic"):
            cfg["topic"] = "fwinbox-" + secrets.token_urlsafe(18).replace("_", "-")
            cfg_path.write_text(json.dumps(cfg))
            os.chmod(cfg_path, 0o600)
        self.topic = cfg["topic"]
        self.public_key = b64u(self.key.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))

    def open(self, sealed: str) -> dict:
        raw = b64u_decode(sealed.strip())
        eph, iv, body = raw[:65], raw[65:77], raw[77:]
        shared = self.key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), eph))
        plain = AESGCM(_hkdf(shared, INBOX_INFO)).decrypt(iv, body, None)
        return json.loads(gzip.decompress(plain))

    def fetch(self, ntfy_base: str, since: str = "13h") -> list[str]:
        """Messages posted to the inbox topic (ntfy keeps them about 12 hours)."""
        url = f"{ntfy_base}/{urllib.parse.quote(self.topic)}/json?poll=1&since={since}"
        req = urllib.request.Request(url, headers={"User-Agent": "fuelwatch/2.0"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            lines = resp.read().decode().splitlines()
        out = []
        for line in lines:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if ev.get("event") == "message" and ev.get("message"):
                out.append(ev["message"])
        return out


# --------------------------------------------------------------------------- validation

def _num(v, lo, hi, default):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return default
    return min(max(v, lo), hi)


def _strs(v, pattern: str, limit: int, maxlen: int = 80) -> list[str]:
    if not isinstance(v, list):
        return []
    rx = re.compile(pattern)
    return [s[:maxlen] for s in v if isinstance(s, str) and rx.fullmatch(s[:maxlen])][:limit]


def clean_settings(s: dict) -> dict:
    """Keep only known settings with sane types and sizes (friends' input is untrusted)."""
    discounts = []
    for r in (s.get("discounts") or [])[:20]:
        if not isinstance(r, dict) or not isinstance(r.get("brand"), str):
            continue
        d = {"brand": r["brand"][:40], "fuel": str(r.get("fuel") or "*")[:20],
             "type": r.get("type") if r.get("type") in ("off", "price", "price_ex") else "off",
             "pence": _num(r.get("pence"), 0, 500, 0)}
        if isinstance(r.get("until"), str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", r["until"]):
            d["until"] = r["until"]
        discounts.append(d)
    return {
        "postcode": str(s.get("postcode") or "")[:10].upper(),
        "radius_miles": _num(s.get("radius_miles"), 0.5, 50, 5),
        "area_alerts": bool(s.get("area_alerts", True)),
        "brands": _strs(s.get("brands"), r"[\w' &.-]{1,40}", 20, 40),
        "stations": _strs(s.get("stations"), r"[A-Za-z0-9_-]{1,80}", MAX_STATIONS),
        "fuels": _strs(s.get("fuels"), r"[A-Z0-9_]{1,20}", 10, 20),
        "min_change_pence": _num(s.get("min_change_pence"), 0, 20, 0.1),
        "discounts": discounts,
    }


# --------------------------------------------------------------------------- profiles

def load_profiles(data_dir: Path) -> dict:
    p = data_dir / "profiles.json"
    return json.loads(p.read_text()) if p.exists() else {}


def sync(wl: dict, inbox: Inbox, ntfy_base: str, data_dir: Path, log=print) -> dict:
    """Apply valid friend saves from the inbox; drop friends the owner removed. Returns profiles."""
    path = data_dir / "profiles.json"
    profiles = load_profiles(data_dir)
    friends = {f["id"]: f for f in (wl.get("friends") or [])
               if isinstance(f, dict) and f.get("id") and f.get("key_hash")}

    for pid in list(profiles):
        f = friends.get(pid)
        if not f or profiles[pid].get("key_hash") != f["key_hash"]:
            log(f"Friends: removed profile {profiles[pid].get('name', pid)} (removed or key reset).")
            del profiles[pid]
            shutil.rmtree(data_dir / "profiles" / pid, ignore_errors=True)

    try:
        messages = inbox.fetch(ntfy_base)
    except Exception as e:
        log(f"WARNING: couldn't read the friends inbox: {e}")
        messages = []

    applied = rejected = 0
    for sealed in messages:
        try:
            data = inbox.open(sealed)
        except Exception:
            rejected += 1
            continue
        pid, key = data.get("id"), data.get("key")
        f = friends.get(pid)
        if not f or not isinstance(key, str) or not hmac.compare_digest(key_hash(key), f["key_hash"]):
            rejected += 1
            continue
        try:
            ts = int(data.get("ts") or 0)
        except (TypeError, ValueError):
            ts = 0
        if pid in profiles and ts <= profiles[pid].get("ts", 0):
            continue  # already applied (ntfy returns the last 12 hours each time)
        topic = data.get("ntfy") or ""
        if topic and not TOPIC_RE.fullmatch(topic):
            rejected += 1
            continue
        profiles[pid] = {
            "name": f.get("name") or pid, "key": key, "key_hash": f["key_hash"], "ntfy": topic,
            "settings": clean_settings(data.get("settings") or {}), "ts": ts,
            "updated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        applied += 1
        log(f"Friends: updated {profiles[pid]['name']}'s alerts.")

    data_dir.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(profiles, indent=1))
    os.chmod(path, 0o600)
    log(f"Friends: {len(profiles)} active profile(s); {applied} update(s) applied"
        + (f", {rejected} message(s) ignored" if rejected else "") + ".")
    return profiles


def sealed_copy(profile: dict) -> str:
    """The friend's settings, encrypted so only their own personal key can open them."""
    body = json.dumps({"settings": profile["settings"], "ntfy": profile.get("ntfy", ""),
                       "ts": profile.get("ts", 0), "updated": profile.get("updated")}).encode()
    iv = os.urandom(12)
    return b64u(iv + AESGCM(_hkdf(profile["key"].encode(), PROFILE_INFO)).encrypt(iv, body, None))


def public_status(profiles: dict) -> dict:
    """What the owner may see about each friend: no postcode, topic or key."""
    return {pid: {"updated": p.get("updated"), "ntfy": bool(p.get("ntfy")),
                  "stations": len(p["settings"].get("stations") or []),
                  "area": bool(p["settings"].get("area_alerts") and p["settings"].get("postcode"))}
            for pid, p in profiles.items()}
