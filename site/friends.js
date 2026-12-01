"use strict";
// Friends: invite links, friend mode, and saving a friend's settings to the server's private inbox.
// Crypto must match friends.py: inbox = ECDH P-256 + HKDF-SHA256("fuelwatch inbox v1") + AES-256-GCM
// over gzip(JSON); profile copies = AES-256-GCM with HKDF-SHA256(personal key, "fuelwatch profile v1").

const INBOX_INFO = "fuelwatch inbox v1";
const PROFILE_INFO = "fuelwatch profile v1";
const FRIEND_KEYS = ["postcode", "radius_miles", "area_alerts", "brands", "stations", "fuels", "min_change_pence", "discounts"];
const MAX_FRIEND_STATIONS = 40;
const te = new TextEncoder();

S.friend = (() => { try { return JSON.parse(store.get("friend") || "null"); } catch { return null; } })();

// ---------------------------------------------------------------- invite links
function parseJoinLink() {
  const m = location.hash.match(/^#join=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)(?:&name=([^&]*))?/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  const name = decodeURIComponent(m[3] || "") || "friend";
  if (store.get("gh_token") && !confirm(`This is an invite link for ${name}. Use this device as ${name}? ` +
      "Your own settings stay safe on GitHub, but this device will show their alerts instead.")) return;
  S.friend = { id: m[1], key: m[2], name };
  store.set("friend", JSON.stringify(S.friend));
  store.set("friend_settings", null);
  S.justJoined = true;
}

function inviteLink(id, key, name) {
  return `${location.origin}${location.pathname}#join=${id}.${key}&name=${encodeURIComponent(name)}`;
}

const randB64u = (n) => bytesToB64u(crypto.getRandomValues(new Uint8Array(n)));
async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", te.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- crypto
async function hkdfKey(ikm, info, usage) {
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode(info) },
    base, { name: "AES-GCM", length: 256 }, false, [usage]);
}

async function sealForServer(obj) {
  const serverKey = await crypto.subtle.importKey("raw", b64uToBytes(S.meta.inbox_key), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, eph.privateKey, 256);
  const aes = await hkdfKey(shared, INBOX_INFO, "encrypt");
  const gz = await new Response(new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, gz));
  const ephRaw = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const out = new Uint8Array(ephRaw.length + iv.length + body.length);
  out.set(ephRaw); out.set(iv, ephRaw.length); out.set(body, ephRaw.length + iv.length);
  return bytesToB64u(out);
}

async function openProfileCopy(sealed, key) {
  const raw = b64uToBytes(sealed);
  const aes = await hkdfKey(te.encode(key), PROFILE_INFO, "decrypt");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, aes, raw.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

// ---------------------------------------------------------------- friend mode: load & save
async function loadFriendSettings() {
  let local = null;
  try { local = JSON.parse(store.get("friend_settings") || "null"); } catch {}
  let server = null;
  const sealed = (S.profiles || {})[S.friend.id];
  if (sealed) { try { server = await openProfileCopy(sealed, S.friend.key); } catch {} }
  S.friendServer = server;
  S.friendLocalTs = local ? local.ts : 0;
  const pick = server && (!local || server.ts >= local.ts) ? server : local;
  const base = pick ? { ...pick.settings, ntfy: pick.ntfy || "" } : { ntfy: "" };
  S.wl = { ...DEFAULT_WL, ...base };
  delete S.wl.push; delete S.wl.friends;
  S.wlSaved = JSON.stringify(S.wl);
  document.body.classList.add("friend-mode");
}

async function friendSave() {
  const topic = String(S.wl.ntfy || "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
    toast("Enter your ntfy topic name first (letters, numbers, - and _ only).", 5000);
    $("f-ntfy").focus();
    return;
  }
  if ((S.wl.stations || []).length > MAX_FRIEND_STATIONS) { toast(`You can save up to ${MAX_FRIEND_STATIONS} stations.`); return; }
  if (!S.meta.inbox_topic || !S.meta.inbox_key) { toast("Saving isn't available yet. Try again after the next price update.", 5000); return; }
  $("save").disabled = true; $("save").textContent = "Saving…";
  try {
    const settings = Object.fromEntries(FRIEND_KEYS.map((k) => [k, S.wl[k]]));
    const ts = Date.now();
    const sealed = await sealForServer({ id: S.friend.id, key: S.friend.key, ts, ntfy: topic, settings });
    if (sealed.length > 4000) throw new Error("too many settings to send; remove some saved stations");
    const r = await fetch(`${S.meta.ntfy_base || "https://ntfy.sh"}/${S.meta.inbox_topic}`, { method: "POST", body: sealed });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    store.set("friend_settings", JSON.stringify({ settings, ntfy: topic, ts }));
    S.friendLocalTs = ts;
    S.wlSaved = JSON.stringify(S.wl);
    updateSavebar();
    renderFriendCards();
    toast("Saved ✓ Your alerts update within 30 minutes.", 4000);
  } catch (e) {
    toast(`Couldn't save: ${e.message}`, 6000);
  } finally {
    $("save").disabled = false; $("save").textContent = "Save";
  }
}

function leaveFriendMode() {
  if (!confirm("Stop using this device for your alerts? Your saved alerts keep working; you can rejoin with your invite link.")) return;
  store.set("friend", null); store.set("friend_settings", null);
  location.reload();
}

// ---------------------------------------------------------------- owner: manage friends
async function addFriend() {
  const name = $("fr-name").value.trim().slice(0, 30);
  if (!name) { toast("Enter a name for your friend."); return; }
  const id = randB64u(6), key = randB64u(16);
  S.wl.friends = [...(S.wl.friends || []), { id, name, key_hash: await sha256hex(key), added: todayUK() }];
  $("fr-name").value = "";
  changed();
  showInvite(name, inviteLink(id, key, name), true);
}

async function resetFriendKey(i) {
  const f = S.wl.friends[i];
  if (!confirm(`Make a new invite link for ${f.name}? Their old link stops working, and they'll need to open the new one and tap Save again.`)) return;
  const key = randB64u(16);
  f.key_hash = await sha256hex(key);
  changed();
  showInvite(f.name, inviteLink(f.id, key, f.name), false);
}

function removeFriend(i) {
  const f = S.wl.friends[i];
  if (!confirm(`Remove ${f.name}? Their alerts stop after you tap Save.`)) return;
  S.wl.friends.splice(i, 1);
  changed();
}

function showInvite(name, link, isNew) {
  $("invite-name").textContent = name;
  $("invite-link").value = link;
  $("invite-new").hidden = !isNew;
  $("invite").showModal();
}

// ---------------------------------------------------------------- cards
function renderFriendCards() {
  if (S.friend) {
    $("f-hello").textContent = `You're setting up alerts for ${S.friend.name}.`;
    if (document.activeElement !== $("f-ntfy")) $("f-ntfy").value = S.wl.ntfy || "";
    const st = $("f-status");
    const confirmed = S.friendServer && S.friendServer.ts >= S.friendLocalTs && S.friendLocalTs;
    if (dirty()) st.innerHTML = `<span class="muted">You have unsaved changes. Tap <b>Save</b> to send them.</span>`;
    else if (confirmed || (S.friendServer && !S.friendLocalTs)) st.innerHTML = `<span class="ok">✓ Your alerts are active.</span> <span class="muted">Last confirmed ${esc(ago(S.friendServer.updated))}.</span>`;
    else if (S.friendLocalTs) st.innerHTML = `<span class="muted">Sent ${esc(ago(new Date(S.friendLocalTs).toISOString()))}. It takes effect within 30 minutes; you'll get a "Fuel watcher is running" alert the first time.</span>`;
    else st.innerHTML = `<span class="muted">Not set up yet. Enter your ntfy topic, choose your area or stations below, then tap <b>Save</b>.</span>`;
    return;
  }
  const list = S.wl.friends || [];
  const status = S.meta.friends_status || {};
  $("fr-list").innerHTML = list.length ? list.map((f, i) => {
    const s = status[f.id];
    const line = !s ? "Invited, not set up yet"
      : !s.ntfy ? "Joined, no ntfy topic yet"
      : `Active · ${s.area ? "area alerts" : ""}${s.area && s.stations ? " + " : ""}${s.stations ? `${s.stations} saved station${s.stations === 1 ? "" : "s"}` : ""} · updated ${ago(s.updated)}`;
    return `<div class="device"><span><b>${esc(f.name)}</b> <span class="muted small">· ${esc(line)}</span></span>
      <span><button class="x" data-fr-reset="${i}" title="New invite link">🔗</button><button class="x" data-fr-del="${i}" aria-label="Remove ${esc(f.name)}">✕</button></span></div>`;
  }).join("") : `<p class="muted small">No friends added yet.</p>`;
}

function wireFriends() {
  $("fr-add").addEventListener("click", addFriend);
  $("fr-name").addEventListener("keydown", (e) => { if (e.key === "Enter") addFriend(); });
  $("fr-list").addEventListener("click", (e) => {
    const r = e.target.closest("[data-fr-reset]"); if (r) return resetFriendKey(Number(r.dataset.frReset));
    const d = e.target.closest("[data-fr-del]"); if (d) return removeFriend(Number(d.dataset.frDel));
  });
  $("f-ntfy").addEventListener("change", (e) => { S.wl.ntfy = e.target.value.trim(); changed(); });
  $("f-leave").addEventListener("click", leaveFriendMode);
  $("invite-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("invite-link").value); toast("Invite link copied."); }
    catch { $("invite-link").select(); }
  });
  $("invite-share").hidden = !navigator.share;
  $("invite-share").addEventListener("click", () =>
    navigator.share({ title: "Phloyd's Fuel Finder", text: `Fuel price alerts for ${$("invite-name").textContent}`, url: $("invite-link").value }).catch(() => {}));
}
