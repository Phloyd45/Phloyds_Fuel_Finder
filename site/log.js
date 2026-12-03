"use strict";
// Fuel log: one row per fill-up, with costs per litre and per mile, compared with UK Fuels (UKF) prices.
// Saved on the device at once, and synced through the server's encrypted inbox (see friends.py) so it
// survives a new phone. The server's copy comes back encrypted with the person's own key.

const LOG_INFO = "fuelwatch log v1"; // must match friends.py
const GAL = 4.54609;
const LG = { entries: {}, sent: {}, server: null, editing: null, vehicle: "", ready: false };

// "Link another device" for the owner: #me=<key>
(() => {
  const m = location.hash.match(/^#me=([A-Za-z0-9_-]{16,})$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  store.set("me", JSON.stringify({ id: "owner", key: m[1] }));
  LG.linked = true;
})();

function logIdentity() {
  if (S.friend) return { id: S.friend.id, key: S.friend.key };
  try { return JSON.parse(store.get("me") || "null"); } catch { return null; }
}
const savedOwnerHash = () => { try { return JSON.parse(S.wlSaved || "{}").owner_key_hash; } catch { return null; } };

function loadLocalLog() {
  try {
    const j = JSON.parse(store.get("fuellog") || "{}");
    LG.entries = j.entries || {}; LG.sent = j.sent || {};
  } catch { LG.entries = {}; LG.sent = {}; }
}
function saveLocalLog() { store.set("fuellog", JSON.stringify({ entries: LG.entries, sent: LG.sent })); }

async function openLogCopy(sealed, key) {
  const raw = b64uToBytes(sealed);
  const aes = await hkdfKey(te.encode(key), LOG_INFO, "decrypt");
  const gz = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, aes, raw.slice(12));
  return JSON.parse(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"))).text());
}

// Called from app.js once the data bundle has loaded.
async function initLog(sealedLogs) {
  loadLocalLog();
  const me = logIdentity();
  LG.server = null;
  if (me && sealedLogs && sealedLogs[me.id]) {
    try { LG.server = Object.fromEntries((await openLogCopy(sealedLogs[me.id], me.key)).map((e) => [e.id, e])); } catch {}
  }
  if (LG.server) { // merge: the newest edit of each entry wins
    for (const [id, e] of Object.entries(LG.server)) if (!LG.entries[id] || LG.entries[id].u < e.u) LG.entries[id] = e;
    saveLocalLog();
  }
  LG.vehicle = store.get("log_vehicle") || "";
  LG.ready = true;
  if (LG.linked) toast("This device is now linked to your fuel log.", 5000);
  resendPending();
}

function pending() {
  return Object.values(LG.entries).filter((e) => !LG.server || !LG.server[e.id] || LG.server[e.id].u < e.u);
}

async function syncEntries(list) {
  const me = logIdentity();
  if (!me || !list.length || !S.meta.inbox_topic || !S.meta.inbox_key) return false;
  if (!S.friend && !savedOwnerHash()) return false; // server can't accept it until Save
  // Pack into as few messages as fit ntfy's 4 KB limit.
  let i = 0, size = Math.min(60, list.length);
  while (i < list.length) {
    const chunk = list.slice(i, i + size);
    const sealed = await sealForServer({ kind: "log", id: me.id, key: me.key, ts: Date.now(), entries: chunk });
    if (sealed.length > 3800 && size > 1) { size = Math.max(1, Math.floor(size / 2)); continue; }
    const r = await fetch(`${S.meta.ntfy_base || "https://ntfy.sh"}/${S.meta.inbox_topic}`, { method: "POST", body: sealed });
    if (!r.ok) return false;
    const now = Date.now();
    for (const e of chunk) LG.sent[e.id] = now;
    i += chunk.length;
  }
  saveLocalLog();
  return true;
}

function resendPending() {
  const hour = 3600e3, now = Date.now();
  const due = pending().filter((e) => !LG.sent[e.id] || now - LG.sent[e.id] > hour);
  if (due.length) syncEntries(due).then(() => renderLog()).catch(() => {});
}

// ---------------------------------------------------------------- maths
function calc(e) {
  const r = { ...e };
  r.ppl = e.l > 0 ? (e.amt * 100) / e.l : null;
  r.mpg = e.l > 0 && e.mi > 0 ? e.mi / (e.l / GAL) : null;
  r.ppm = e.mi > 0 ? (e.amt * 100) / e.mi : null;
  const hasU = e.ukf != null && e.ukf !== "";
  r.diff = hasU ? e.ukf - e.amt : null; // as in your spreadsheet: negative = UK Fuels was cheaper
  r.uppl = hasU && e.l > 0 ? (e.ukf * 100) / e.l : null;
  r.dppl = r.ppl != null && r.uppl != null ? r.uppl - r.ppl : null;
  r.uppm = hasU && e.mi > 0 ? (e.ukf * 100) / e.mi : null;
  return r;
}
// Totals. UK Fuels comparisons only use fill-ups that have a UKF amount, so they compare like with like.
function totals(rows) {
  const sum = (list, k) => list.reduce((a, r) => a + (r[k] || 0), 0);
  const all = calc({ mi: sum(rows, "mi"), amt: sum(rows, "amt"), l: sum(rows, "l") });
  const withU = rows.filter((r) => r.ukf != null && r.ukf !== "");
  if (withU.length) {
    const u = calc({ mi: sum(withU, "mi"), amt: sum(withU, "amt"), l: sum(withU, "l"), ukf: sum(withU, "ukf") });
    Object.assign(all, { ukf: u.ukf, diff: u.diff, uppl: u.uppl, dppl: u.dppl, uppm: u.uppm, ukfCount: withU.length });
  }
  return all;
}

const money = (v) => (v == null ? "" : `£${v.toFixed(2)}`);
const pen = (v) => (v == null ? "" : `${v.toFixed(1)}p`);
const one = (v) => (v == null ? "" : v.toFixed(1));
const signed = (v, f) => (v == null ? "" : (v > 0 ? "+" : v < 0 ? "−" : "") + f(Math.abs(v)));
const fmtD = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "2-digit" });

// The UK Fuels price for this week, from a "fixed price ex VAT" discount (inc VAT), if you have one.
function ukfPriceHint() {
  const r = (S.wl.discounts || []).find((x) => x.type === "price_ex" && validRule(x) && !expired(x));
  return r ? { ppl: offerPrice(r, 0), label: `${r.brand} ${shortFuel(r.fuel === "*" ? "" : r.fuel) || "fuel"}` } : null;
}

// ---------------------------------------------------------------- UI
const COLS = [
  ["Date", (r) => fmtD(r.d)], ["Miles", (r) => one(r.mi)], ["Amount", (r) => money(r.amt)], ["Litres", (r) => r.l.toFixed(2)],
  ["PPL", (r) => pen(r.ppl)], ["MPG", (r) => one(r.mpg)], ["Pence per mile", (r) => pen(r.ppm)], ["Vehicle", (r) => esc(r.v)],
  ["Difference", (r) => signed(r.diff, (v) => `£${v.toFixed(2)}`)], ["UKF Amount", (r) => money(r.ukf)], ["UKF PPL", (r) => pen(r.uppl)],
  ["Difference PPL", (r) => signed(r.dppl, (v) => `${v.toFixed(1)}p`)], ["UKF PPM", (r) => pen(r.uppm)],
];

function visibleRows() {
  return Object.values(LG.entries).filter((e) => !e.del && (!LG.vehicle || e.v === LG.vehicle))
    .sort((a, b) => (b.d === a.d ? b.u - a.u : b.d < a.d ? -1 : 1)).map(calc);
}
function vehicles() {
  return [...new Set(Object.values(LG.entries).filter((e) => !e.del && e.v).map((e) => e.v))].sort();
}

function renderLog() {
  if (!LG.ready) return;
  // Sync status
  const me = logIdentity(), waiting = pending().length;
  let sync;
  if (!S.friend && !me) sync = `Saved on this device only. <button class="btn ghost" id="lg-sync-on" type="button">Turn on sync</button>
      <span class="muted small">Keeps your log safe and on all your devices (needs Save once).</span>`;
  else if (!S.friend && !savedOwnerHash()) sync = `<span class="muted">Sync is ready. Tap <b>Save</b> (bottom bar) to finish turning it on.</span>`;
  else if (!S.meta.inbox_topic) sync = `<span class="muted">Saved on this device. Sync starts after the next price update.</span>`;
  else if (waiting) sync = `<span class="muted">${waiting} entr${waiting === 1 ? "y" : "ies"} waiting to sync (within 30 minutes).</span>`;
  else sync = `<span class="ok">✓ Synced.</span>`;
  if (!S.friend && me && savedOwnerHash()) sync += ` <button class="btn ghost" id="lg-link" type="button">Link another device</button>`;
  $("lg-sync").innerHTML = sync;

  // Form helpers
  const vs = vehicles();
  $("lg-vlist").innerHTML = vs.map((v) => `<option value="${esc(v)}">`).join("");
  $("lg-filter").innerHTML = `<option value="">All vehicles</option>` + vs.map((v) => `<option ${v === LG.vehicle ? "selected" : ""}>${esc(v)}</option>`).join("");
  const hint = ukfPriceHint();
  $("lg-ukf-hint").hidden = !hint;
  if (hint) $("lg-ukf-hint").textContent = `Use this week's UK Fuels price (${hint.ppl.toFixed(1)}p/L)`;
  preview();

  // Summary + table
  const rows = visibleRows();
  const t = totals(rows);
  $("lg-summary").innerHTML = rows.length ? [
    ["Fill-ups", rows.length], ["Miles", Math.round(t.mi).toLocaleString()], ["Spent", money(t.amt)],
    ["Average MPG", one(t.mpg) || "–"], ["Pence per mile", pen(t.ppm) || "–"],
    ...(t.diff != null ? [[`UK Fuels difference (${t.ukfCount} fill-up${t.ukfCount === 1 ? "" : "s"})`, signed(t.diff, (v) => `£${v.toFixed(2)}`)]] : []),
  ].map(([k, v]) => `<div class="tile"><span>${k}</span><b>${v}</b></div>`).join("") : "";
  $("lg-table").innerHTML = rows.length ? `<table>
      <thead><tr>${COLS.map(([h]) => `<th>${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => `<tr data-edit="${esc(r.id)}" title="Tap to edit">${COLS.map(([, f]) => `<td>${f(r)}</td>`).join("")}</tr>`).join("")}</tbody>
      <tfoot><tr><td>Total</td><td>${one(t.mi)}</td><td>${money(t.amt)}</td><td>${t.l.toFixed(2)}</td><td>${pen(t.ppl)}</td><td>${one(t.mpg)}</td>
        <td>${pen(t.ppm)}</td><td></td><td>${signed(t.diff, (v) => `£${v.toFixed(2)}`)}</td><td>${money(t.ukf)}</td><td>${pen(t.uppl)}</td>
        <td>${signed(t.dppl, (v) => `${v.toFixed(1)}p`)}</td><td>${pen(t.uppm)}</td></tr></tfoot>
    </table>` : `<p class="muted small" style="margin:0">No fill-ups yet. Add your first above, or import a CSV.</p>`;
}

function formEntry() {
  const num = (id) => ($(id).value === "" ? null : Number($(id).value));
  const l = num("lg-l");
  let ukf = num("lg-ukf");
  const ukfPpl = num("lg-ukfppl");
  if (ukf == null && ukfPpl != null && l) ukf = Math.round(ukfPpl * l) / 100;
  return { d: $("lg-d").value, v: $("lg-v").value.trim(), mi: num("lg-mi"), amt: num("lg-amt"), l, ukf };
}

function preview() {
  const e = formEntry();
  if (!(e.l > 0) || e.amt == null) { $("lg-preview").textContent = ""; return; }
  const r = calc({ ...e, mi: e.mi || 0 });
  $("lg-preview").textContent = [`${pen(r.ppl)}/L`, r.mpg ? `${one(r.mpg)} mpg` : "", r.ppm ? `${pen(r.ppm)}/mile` : "",
    r.uppl != null ? `UKF ${pen(r.uppl)}/L (${signed(r.diff, (v) => `£${v.toFixed(2)}`)})` : ""].filter(Boolean).join(" · ");
}

function clearForm() {
  LG.editing = null;
  $("lg-d").value = todayUK();
  for (const id of ["lg-mi", "lg-amt", "lg-l", "lg-ukf", "lg-ukfppl"]) $(id).value = "";
  $("lg-v").value = store.get("log_last_vehicle") || "";
  $("lg-save").textContent = "Add fill-up";
  $("lg-delete").hidden = true; $("lg-cancel").hidden = true;
  preview();
}

function newId() { return randB64u(9); }

async function saveEntry() {
  const e = formEntry();
  if (!e.d) return toast("Enter the date.");
  if (!(e.l > 0)) return toast("Enter the litres.");
  if (e.amt == null || e.amt < 0) return toast("Enter the amount paid.");
  if (e.mi == null || e.mi < 0) return toast("Enter the miles since your last fill-up.");
  const id = LG.editing || newId();
  const entry = { id, u: Date.now(), d: e.d, v: e.v, mi: e.mi, amt: e.amt, l: e.l };
  if (e.ukf != null) entry.ukf = e.ukf;
  LG.entries[id] = entry;
  if (e.v) store.set("log_last_vehicle", e.v);
  saveLocalLog();
  toast(LG.editing ? "Fill-up updated." : "Fill-up added.");
  clearForm(); renderLog();
  syncEntries([entry]).then(() => renderLog()).catch(() => {});
}

function editEntry(id) {
  const e = LG.entries[id]; if (!e) return;
  LG.editing = id;
  $("lg-d").value = e.d; $("lg-v").value = e.v || ""; $("lg-mi").value = e.mi; $("lg-amt").value = e.amt; $("lg-l").value = e.l;
  $("lg-ukf").value = e.ukf ?? ""; $("lg-ukfppl").value = "";
  $("lg-save").textContent = "Save changes";
  $("lg-delete").hidden = false; $("lg-cancel").hidden = false;
  preview();
  $("lg-form").scrollIntoView({ behavior: "smooth", block: "start" });
}

function deleteEntry() {
  const id = LG.editing; if (!id || !confirm("Delete this fill-up?")) return;
  const tomb = { id, u: Date.now(), del: true };
  LG.entries[id] = tomb; saveLocalLog();
  clearForm(); renderLog();
  syncEntries([tomb]).then(() => renderLog()).catch(() => {});
}

// ---------------------------------------------------------------- CSV
// Export in the same layout as your spreadsheet: newest first, UK dates, money and per-litre/per-mile in £.
function logCsv() {
  const rows = visibleRows();
  const head = ["Date", "Miles", "Amount", "litres", "PPL", "MPG", "Pence Per mile", "Vehicle", "Difference",
    "UKF (UK Fuels) Amount", "UKF PPL", "Difference PPL", "UKF PPM"];
  const gbp = (v) => (v == null ? "" : `${v < 0 ? "-" : ""}£${Math.abs(v).toFixed(2)}`);
  const perL = (p) => (p == null ? "" : gbp(p / 100)); // pence -> £
  const ukDate = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
  const body = rows.map((r) => [ukDate(r.d), r.mi.toFixed(1), gbp(r.amt), r.l.toFixed(2), perL(r.ppl), r.mpg == null ? "" : r.mpg.toFixed(2),
    perL(r.ppm), r.v, gbp(r.diff), gbp(r.ukf), perL(r.uppl), perL(r.dppl), perL(r.uppm)].map(csvEscape).join(","));
  return [head.join(","), ...body].join("\n") + "\n";
}

function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === "," || c === "\t") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

function parseDate(s) {
  s = s.trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/); // UK day/month/year
  if (m) { const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; }
  const t = Date.parse(s);
  return isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

async function importCsv(file) {
  const rows = parseCsv(await file.text());
  if (!rows.length) return toast("That file has no rows to import.");
  let ci, body;
  if (parseDate(rows[0][0] || "")) {
    // No header row: your spreadsheet's order (Date, Miles, Amount, Litres, PPL, MPG, PPM, Vehicle,
    // Difference, UKF Amount, UKF PPL, Difference PPL, UKF PPM)
    ci = { d: 0, mi: 1, amt: 2, l: 3, v: 7, ukf: 9, uppl: 10 };
    body = rows;
  } else {
    const head = rows[0].map((h) => h.toLowerCase().replace(/[^a-z]/g, ""));
    const col = (...names) => head.findIndex((h) => names.includes(h));
    ci = { d: col("date"), mi: col("miles", "mileage"), amt: col("amount", "cost", "total"), l: col("litres", "liters"),
      v: col("vehicle", "car", "reg"), ukf: col("ukfukfuelsamount", "ukfamount", "ukfuelsamount"), uppl: col("ukfppl") };
    body = rows.slice(1);
  }
  if (ci.d < 0 || ci.l < 0 || ci.amt < 0) return toast("Couldn't find Date, Amount and Litres columns in that file.", 6000);
  const n = (s) => { const v = parseFloat(String(s ?? "").replace(/[£,p\s]/g, "")); return isFinite(v) ? v : null; };
  const existing = new Set(Object.values(LG.entries).filter((e) => !e.del).map((e) => `${e.d}|${e.v}|${e.l}|${e.amt}`));
  const added = []; let skipped = 0;
  for (const r of body) {
    const d = parseDate(r[ci.d] || ""), l = n(r[ci.l]), amt = n(r[ci.amt]);
    if (!d || !(l > 0) || amt == null) { skipped++; continue; }
    const e = { id: newId(), u: Date.now(), d, v: ci.v >= 0 ? String(r[ci.v] || "").trim().slice(0, 30) : "", mi: ci.mi >= 0 ? n(r[ci.mi]) || 0 : 0, amt, l };
    let ukf = ci.ukf >= 0 ? n(r[ci.ukf]) : null;
    if (ukf == null && ci.uppl >= 0 && n(r[ci.uppl]) != null) {
      const ppl = n(r[ci.uppl]) < 10 ? n(r[ci.uppl]) * 100 : n(r[ci.uppl]); // £1.42 or 142p
      ukf = Math.round(ppl * l) / 100;
    }
    if (ukf != null) e.ukf = ukf;
    const k = `${e.d}|${e.v}|${e.l}|${e.amt}`;
    if (existing.has(k)) { skipped++; continue; }
    existing.add(k); LG.entries[e.id] = e; added.push(e);
  }
  saveLocalLog(); renderLog();
  toast(`Imported ${added.length} fill-up${added.length === 1 ? "" : "s"}${skipped ? `, skipped ${skipped} (duplicates or incomplete)` : ""}.`, 6000);
  syncEntries(added).then(() => renderLog()).catch(() => {});
}

// ---------------------------------------------------------------- events
async function turnOnSync() {
  const key = randB64u(16);
  store.set("me", JSON.stringify({ id: "owner", key }));
  S.wl.owner_key_hash = await sha256hex(key);
  changed();
  toast("Tap Save (bottom bar) to finish turning on sync.", 5000);
  renderLog();
}

$("lg-form").addEventListener("input", preview);
$("lg-save").addEventListener("click", saveEntry);
$("lg-cancel").addEventListener("click", clearForm);
$("lg-delete").addEventListener("click", deleteEntry);
$("lg-ukf-hint").addEventListener("click", () => {
  const h = ukfPriceHint(); if (!h) return;
  $("lg-ukfppl").value = h.ppl.toFixed(2); $("lg-ukf").value = ""; preview();
});
$("lg-ukf").addEventListener("input", () => { if ($("lg-ukf").value) $("lg-ukfppl").value = ""; });
$("lg-ukfppl").addEventListener("input", () => { if ($("lg-ukfppl").value) $("lg-ukf").value = ""; });
$("lg-table").addEventListener("click", (e) => { const tr = e.target.closest("[data-edit]"); if (tr) editEntry(tr.dataset.edit); });
$("lg-filter").addEventListener("change", (e) => { LG.vehicle = e.target.value; store.set("log_vehicle", LG.vehicle); renderLog(); });
$("lg-export").addEventListener("click", () => download(`fuel-log-${todayUK()}.csv`, logCsv()));
$("lg-import").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) importCsv(f); e.target.value = ""; });
$("lg-sync").addEventListener("click", (e) => {
  if (e.target.id === "lg-sync-on") turnOnSync();
  if (e.target.id === "lg-link") {
    const me = logIdentity();
    showInvite("another of your devices", `${location.origin}${location.pathname}#me=${me.key}`, false);
  }
});
