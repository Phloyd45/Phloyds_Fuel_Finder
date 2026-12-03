"use strict";

// ---------------------------------------------------------------- state
const S = {
  stations: [],          // compact rows from data/stations.json
  byId: new Map(),
  meta: {},
  fuelCodes: [],
  brands: [],            // [{name, key, count}]
  selBrands: new Set(),  // brand keys selected in search
  near: null,            // {lat, lon, label}
  shown: 60,
  wl: null,              // watchlist being edited
  wlSaved: null,         // JSON string of last saved watchlist
  wlSha: null,
};
const PAGE = 60;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

const DEFAULT_WL = { postcode: "", radius_miles: 5, area_alerts: true, brands: [], stations: [], fuels: ["E10"], min_change_pence: 0.1, discounts: [] };
const fuelName = (c) => (S.meta.fuel_names || {})[c] || c;
const shortFuel = (c) => fuelName(c).replace(/\s*\(.*\)/, "");

function miles(lat1, lon1, lat2, lon2) {
  const r = 3958.8, rad = Math.PI / 180;
  const dp = (lat2 - lat1) * rad, dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

const STALE_DAYS = 14; // prices unchanged this long are flagged as possibly out of date

function ageDays(ts) {
  if (!ts) return null;
  const t = Date.parse(ts.length <= 16 ? ts + "Z" : ts);
  return isNaN(t) ? null : (Date.now() - t) / 86400000;
}
const isStale = (ts) => { const d = ageDays(ts); return d != null && d >= STALE_DAYS; };
const STALE_TIP = `Not updated for ${STALE_DAYS}+ days. It may be out of date.`;

function ago(ts) {
  if (!ts) return "";
  const t = Date.parse(ts.length <= 16 ? ts + "Z" : ts);
  if (isNaN(t)) return "";
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 60) return `${Math.max(m, 0)}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function toast(msg, ms = 2800) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

async function geocode(text) {
  const q = text.trim();
  if (!q) return null;
  let r = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(q)}`);
  if (r.ok) { const j = await r.json(); return { lat: j.result.latitude, lon: j.result.longitude, label: j.result.postcode }; }
  r = await fetch(`https://api.postcodes.io/outcodes/${encodeURIComponent(q.replace(/\s+/g, ""))}`);
  if (r.ok) { const j = await r.json(); return { lat: j.result.latitude, lon: j.result.longitude, label: j.result.outcode }; }
  throw new Error(`Couldn't find postcode "${q}"`);
}

// ---------------------------------------------------------------- loading
// ---------------------------------------------------------------- password-protected data
const KDF_ITERATIONS = 200000; // must match SITE_KDF_ITERATIONS in fuelwatch.py

// Decrypts OpenSSL "Salted__" AES-256-CBC output (PBKDF2-SHA256 key + IV) and un-gzips it.
async function decryptData(buf, password) {
  const b = new Uint8Array(buf);
  if (new TextDecoder().decode(b.slice(0, 8)) !== "Salted__") throw new Error("Unexpected data format");
  const salt = b.slice(8, 16), body = b.slice(16);
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: KDF_ITERATIONS, hash: "SHA-256" }, base, 384));
  const key = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-CBC", false, ["decrypt"]);
  const gz = await crypto.subtle.decrypt({ name: "AES-CBC", iv: bits.slice(32, 48) }, key, body);
  const text = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  return JSON.parse(text);
}

function askPassword(errorMsg) {
  return new Promise((resolve) => {
    const dlg = $("lock");
    $("lock-error").textContent = errorMsg || "";
    $("lock-error").hidden = !errorMsg;
    $("lock-pw").value = "";
    dlg.showModal();
    $("lock-pw").focus();
    $("lock-form").onsubmit = (e) => {
      e.preventDefault();
      const pw = $("lock-pw").value;
      if (!pw) return;
      $("lock-go").disabled = true; $("lock-go").textContent = "Unlocking…";
      resolve(pw);
    };
  });
}

async function loadStations() {
  const r = await fetch("data/stations.enc", { cache: "no-cache" });
  if (!r.ok) throw new Error("missing");
  const buf = await r.arrayBuffer();
  let pw = store.get("site_pw");
  let err = "";
  for (;;) {
    if (!pw) pw = await askPassword(err);
    try {
      const data = await decryptData(buf, pw);
      store.set("site_pw", pw);
      if ($("lock").open) $("lock").close();
      return data;
    } catch {
      store.set("site_pw", null);
      pw = null;
      err = "That password didn't work. Try again.";
      $("lock-go").disabled = false; $("lock-go").textContent = "Unlock";
    }
  }
}

async function load() {
  parseJoinLink();
  try {
    const j = await loadStations();
    S.meta = j.meta || {};
    S.stations = j.stations || [];
    S.history = j.history || {};
    S.profiles = j.profiles || {};
    S.logsSealed = j.logs || {};
  } catch (e) {
    try { const r = await fetch("data/meta.json", { cache: "no-cache" }); if (r.ok) S.meta = await r.json(); } catch {}
    $("updated").textContent = "No price data yet. It appears after the next scheduled run.";
  }
  for (const s of S.stations) {
    s.k = norm(s.b || s.n);
    s.h = `${s.n} ${s.b} ${s.a} ${s.t} ${s.p} ${s.p.replace(/\s/g, "")}`.toLowerCase();
    S.byId.set(s.i, s);
  }
  const codes = new Map();
  const brands = new Map();
  for (const s of S.stations) {
    for (const c in s.f) codes.set(c, (codes.get(c) || 0) + 1);
    if (s.b) {
      const k = norm(s.b);
      const e = brands.get(k) || { name: s.b, key: k, count: 0 };
      e.count++; brands.set(k, e);
    }
  }
  const ORDER = ["E10", "E5", "B7_STANDARD", "B7_PREMIUM", "B10", "HVO"];
  const rank = (c) => (ORDER.includes(c) ? ORDER.indexOf(c) : ORDER.length);
  S.fuelCodes = [...codes.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1]).map(([c]) => c);
  S.brands = [...brands.values()].sort((a, b) => b.count - a.count);
  if (S.meta.generated_at) {
    $("updated").textContent = `${S.stations.length.toLocaleString()} UK stations · prices updated ${ago(S.meta.generated_at)}`;
  }
  $("repo-name").textContent = S.meta.repo || "this";

  // Fuel selector
  const pref = store.get("fuel_choice") || "E10"; // petrol unless you've picked another fuel
  $("fuel").innerHTML = S.fuelCodes.map((c) => `<option value="${esc(c)}">${esc(fuelName(c))}</option>`).join("");
  if (pref && S.fuelCodes.includes(pref)) $("fuel").value = pref;

  await loadWatchlist();
  await initLog(S.logsSealed);
  clearForm();
  restoreSearch();
  renderBrandChips();
  renderAlerts();
  if (!$("tab-trip").hidden) renderTripForm();
  if (!$("tab-log").hidden) renderLog();
  if (S.friend) {
    $("updated").textContent += ` · ${S.friend.name}'s alerts`;
    if (S.justJoined) {
      document.querySelector('.tab[data-tab="alerts"]').click();
      toast(`Welcome, ${S.friend.name}! Set up your alerts here, then tap Save.`, 6000);
    }
  }
  S.view = store.get("view") === "map" ? "map" : "list";
  document.querySelectorAll(".vt").forEach((b) => b.classList.toggle("active", b.dataset.view === S.view));
  $("map").hidden = S.view !== "map";
  $("results").hidden = S.view === "map";
  await applyNear();
}

async function loadWatchlist() {
  if (S.friend) return loadFriendSettings();
  let wl = null;
  const repo = S.meta.repo, branch = S.meta.branch || "main";
  if (repo) {
    try {
      const headers = { Accept: "application/vnd.github+json" };
      const tok = store.get("gh_token");
      if (tok) headers.Authorization = `Bearer ${tok}`;
      const r = await fetch(`https://api.github.com/repos/${repo}/contents/watchlist.json?ref=${encodeURIComponent(branch)}`, { headers, cache: "no-store" });
      if (r.ok) {
        const j = await r.json();
        S.wlSha = j.sha;
        wl = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(j.content.replace(/\n/g, "")), (c) => c.charCodeAt(0))));
      }
    } catch {}
  }
  if (!wl) {
    try { const r = await fetch("data/watchlist.json", { cache: "no-cache" }); if (r.ok) wl = await r.json(); } catch {}
  }
  S.wl = { ...DEFAULT_WL, ...(wl || {}) };
  S.wlSaved = JSON.stringify(S.wl);
}

// ---------------------------------------------------------------- search
function restoreSearch() {
  S.useDisc = store.get("use_disc") !== "0";
  $("q").value = store.get("q") || "";
  $("near").value = store.get("near") || "";
  $("radius").value = store.get("radius") || "5";
  $("sort").value = store.get("sort") || "price";
  try { S.selBrands = new Set(JSON.parse(store.get("brands") || "[]")); } catch {}
}

function saveSearch() {
  store.set("q", $("q").value);
  store.set("near", $("near").value);
  store.set("radius", $("radius").value);
  store.set("sort", $("sort").value);
  store.set("brands", JSON.stringify([...S.selBrands]));
}

function brandChipHtml(b, pressed, showCount = true) {
  return `<button class="chip" data-key="${esc(b.key)}" aria-pressed="${pressed}">${esc(b.name)}${showCount ? `<span class="n">${b.count}</span>` : ""}</button>`;
}

function renderBrandChips() {
  const top = S.brands.slice(0, 16);
  const extra = S.brands.filter((b) => S.selBrands.has(b.key) && !top.includes(b));
  $("brand-chips").innerHTML = [...top, ...extra].map((b) => brandChipHtml(b, S.selBrands.has(b.key))).join("");
}

async function applyNear() {
  const txt = $("near").value.trim();
  $("near-error").hidden = true;
  if (!txt) { S.near = null; }
  else if (!S.near || S.near.query !== txt) {
    try { S.near = { ...(await geocode(txt)), query: txt }; }
    catch (e) { S.near = null; $("near-error").textContent = e.message; $("near-error").hidden = false; }
  }
  $("alert-search").disabled = !S.near;
  $("alert-search").title = S.near ? "Get notified when prices change at these stations" : "Enter a 'near' postcode first";
  S.shown = PAGE;
  renderResults();
}

function filtered() {
  const q = $("q").value.trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  const radius = Number($("radius").value);
  const fuel = $("fuel").value;
  const rules = activeRules();
  const out = [];
  for (const s of S.stations) {
    if (S.selBrands.size && !S.selBrands.has(s.k)) continue;
    if (terms.length && !terms.every((t) => s.h.includes(t))) continue;
    let d = null;
    if (S.near) {
      if (s.y == null) continue;
      d = miles(S.near.lat, S.near.lon, s.y, s.x);
      if (d > radius) continue;
    }
    const mine = myPrice(s, fuel, rules);
    out.push({ s, d, price: mine == null ? Infinity : mine });
  }
  const sort = $("sort").value;
  if (sort === "distance" && S.near) out.sort((a, b) => a.d - b.d);
  else if (sort === "name") out.sort((a, b) => a.s.n.localeCompare(b.s.n));
  else out.sort((a, b) => a.price - b.price || (a.d ?? 0) - (b.d ?? 0));
  return out;
}

// Driving directions in Google Maps (opens the Google Maps app on Android and iPhone).
// Driving directions in the navigation app chosen on this device (⚙︎ Settings).
const NAV_APPS = {
  google: { name: "Google Maps", url: (s) => `https://www.google.com/maps/dir/?api=1&destination=${s.y},${s.x}&travelmode=driving` },
  waze: { name: "Waze", url: (s) => `https://waze.com/ul?ll=${s.y},${s.x}&navigate=yes` },
  apple: { name: "Apple Maps", url: (s) => `https://maps.apple.com/?daddr=${s.y},${s.x}&dirflg=d` },
};
const navPref = () => { const v = store.get("nav_app"); return v === "ask" || NAV_APPS[v] ? v : "google"; };
function navUrl(s, app) { return NAV_APPS[app || navPref()].url(s); }

function navButton(s) {
  const pref = navPref();
  if (pref === "ask") return `<button class="act" data-nav="${esc(s.i)}">🧭 Navigate</button>`;
  return `<a class="act" href="${esc(navUrl(s, pref))}" target="_blank" rel="noopener" title="Directions in ${esc(NAV_APPS[pref].name)}">🧭 Navigate</a>`;
}

function chooseNav(id) {
  const s = S.byId.get(id); if (!s) return;
  $("nav-dest").textContent = s.n || s.b || "this station";
  $("nav-links").innerHTML = Object.entries(NAV_APPS).map(([k, a]) =>
    `<a class="btn ghost" href="${esc(a.url(s))}" target="_blank" rel="noopener" data-close-nav>${esc(a.name)}</a>`).join("");
  $("nav-choose").showModal();
}

// Switch to the map, zoom in on a station and open its card there.
function gotoStation(id) {
  const s = S.byId.get(id);
  if (!s || s.y == null) return;
  if ($("tab-search").hidden) document.querySelector('.tab[data-tab="search"]').click();
  S.focusId = id;
  if (S.view !== "map") setView("map"); else renderMap();
  if (!S.map) return;
  let m = S.markers && S.markers.get(id);
  if (!m) m = addPin({ s, d: null }, $("fuel").value, activeRules(), "mid"); // not in the current search
  // Jump without animation so the popup can pan itself fully into view.
  S.map.setView([s.y, s.x], Math.max(S.map.getZoom(), 15), { animate: false });
  m.openPopup();
  $("map").scrollIntoView({ behavior: "smooth", block: "start" });
}

function stationCard({ s, d }, best, fuel) {
  const rules = activeRules();
  const saved = S.wl.stations.includes(s.i);
  const brand = s.b && !norm(s.n).includes(norm(s.b)) ? `<div class="st-brand">${esc(s.b)}</div>` : "";
  const codes = Object.keys(s.f).sort((a, b) => (a === fuel ? -1 : b === fuel ? 1 : S.fuelCodes.indexOf(a) - S.fuelCodes.indexOf(b)));
  const prices = codes.map((c) => {
    const [p, ts] = s.f[c];
    const mine = myPrice(s, c, rules);
    const stale = isStale(ts);
    const cls = ["price", c === fuel ? "sel" : "", c === fuel && best[c] === mine ? "best" : "", mine !== p ? "disc" : "", stale ? "stale" : ""].join(" ");
    const pump = mine !== p ? `<small class="pump">pump ${p.toFixed(1)}p</small>` : "";
    const when = stale ? `<small class="old">⚠ ${esc(ago(ts).replace(" ago", " old"))}</small>` : `<small>${esc(ago(ts))}</small>`;
    return `<div class="${cls}" title="${esc(fuelName(c) + (stale ? " · " + STALE_TIP : ""))}"><small>${esc(shortFuel(c))}</small><b>${mine.toFixed(1)}p</b>${pump}${when}</div>`;
  }).join("") || `<span class="muted small">No prices reported</span>`;
  const tags = [
    d != null ? `<span>${d.toFixed(1)} mi</span>` : "",
    s.s ? "<span>Supermarket</span>" : "",
    s.m ? "<span>Motorway</span>" : "",
    s.c ? `<span class="closed">Temporarily closed</span>` : "",
  ].join("");
  const located = s.y != null && s.x != null;
  const actions = [
    located ? `<button class="act act-map" data-goto="${esc(s.i)}">🗺 Map</button>` : "",
    located ? navButton(s) : "",
    typeof hasHistory === "function" && hasHistory(s.i) ? `<button class="act" data-hist="${esc(s.i)}">📈 History</button>` : "",
  ].join("");
  return `<article class="st">
    <div><div class="st-name">${esc(s.n || s.b)}</div>${brand}</div>
    <button class="star ${saved ? "on" : ""}" data-id="${esc(s.i)}" aria-pressed="${saved}">${saved ? "★ Watching" : "☆ Watch"}</button>
    <div class="st-addr">${esc([s.a, s.t, s.p].filter(Boolean).join(", "))}</div>
    <div class="st-tags">${tags}</div>
    <div class="prices">${prices}</div>
    ${actions ? `<div class="st-actions">${actions}</div>` : ""}
  </article>`;
}

// ---------------------------------------------------------------- my discounts
const todayUK = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
const validRule = (r) => r && r.brand && r.pence !== "" && r.pence != null && isFinite(Number(r.pence));
const expired = (r) => r.until && r.until < todayUK();

const VAT_PERCENT = 20; // UK standard rate on road fuel (must match fuelwatch.py)

// The per-litre price a rule gives, inc VAT, for a pump price of `base`.
function offerPrice(r, base) {
  const a = Number(r.pence);
  if (r.type === "price_ex") return a * (1 + Number(r.vat ?? VAT_PERCENT) / 100);
  if (r.type === "price") return a;
  return base - a;
}

// Rules in force right now (none if the "My discounts" switch is off).
function activeRules() {
  if (!S.useDisc) return [];
  return (S.wl.discounts || []).filter((r) => validRule(r) && !expired(r));
}

// What you'd pay at station s for fuel code: the best applicable discount wins (they don't stack).
function myPrice(s, code, rules) {
  const base = s.f[code] ? s.f[code][0] : null;
  if (base == null) return null;
  let best = base;
  for (const r of rules) {
    const f = (r.fuel || "*").toUpperCase();
    if (f !== "*" && f !== code) continue;
    const k = norm(r.brand);
    if (!k || !(s.k === k || s.k.startsWith(k))) continue;
    best = Math.min(best, offerPrice(r, base));
  }
  return Math.round(best * 10) / 10;
}

function bestPrices(items) {
  const rules = activeRules();
  const best = {};
  for (const { s } of items) for (const c in s.f) {
    const p = myPrice(s, c, rules);
    if (!(c in best) || p < best[c]) best[c] = p;
  }
  return best;
}

function renderResults() {
  saveSearch();
  const items = filtered();
  const fuel = $("fuel").value;
  const best = bestPrices(items);
  const q = $("q").value.trim();
  if (!S.stations.length) {
    $("results").innerHTML = `<div class="empty">No station data yet.</div>`;
  } else if (!q && !S.near && !S.selBrands.size) {
    $("results").innerHTML = `<div class="empty">Search for a station or town, or enter a postcode to see what's nearby.</div>`;
    $("result-count").textContent = "";
    $("more").hidden = true;
    S.lastItems = [];
    if (S.view === "map") renderMap();
    return;
  } else if (!items.length) {
    $("results").innerHTML = `<div class="empty">No stations match.</div>`;
  } else {
    $("results").innerHTML = items.slice(0, S.shown).map((it) => stationCard(it, best, fuel)).join("");
  }
  const cheapest = best[fuel];
  $("result-count").textContent = `${items.length.toLocaleString()} station${items.length === 1 ? "" : "s"}` +
    (cheapest != null && isFinite(cheapest) ? ` · cheapest ${shortFuel(fuel)} ${cheapest.toFixed(1)}p` : "");
  const staleN = items.filter((it) => it.s.f[fuel] && isStale(it.s.f[fuel][1])).length;
  $("stale-note").hidden = !staleN;
  $("stale-note").textContent = staleN
    ? `⚠ ${staleN} ${shortFuel(fuel).toLowerCase()} price${staleN === 1 ? " hasn't" : "s haven't"} been updated for ${STALE_DAYS}+ days and may be out of date.`
    : "";
  $("more").hidden = S.view === "map" || items.length <= S.shown;
  S.lastItems = items;
  if (S.view === "map") renderMap();
}

// ---------------------------------------------------------------- map
const MAP_LIMIT = 600;

function setView(view) {
  S.view = view;
  store.set("view", view);
  document.querySelectorAll(".vt").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $("map").hidden = view !== "map";
  $("results").hidden = view === "map";
  renderResults();
}

function addPin(it, fuel, rules, band, price) {
  const p = price === undefined ? myPrice(it.s, fuel, rules) : price;
  const fav = S.wl.stations.includes(it.s.i) ? " fav" : "";
  const icon = L.divIcon({
    className: `pin-wrap${it.s.i === S.focusId ? " focus" : ""}`,
    html: `<span class="pin ${p == null ? "none" : band}${fav}">${band === "stale" ? "⚠ " : ""}${p == null ? "–" : p.toFixed(1)}</span>`,
    iconSize: [56, 28], iconAnchor: [28, 28], popupAnchor: [0, -26],
  });
  const m = L.marker([it.s.y, it.s.x], { icon, title: it.s.n || it.s.b,
    zIndexOffset: it.s.i === S.focusId ? 2000 : band === "low" ? 1000 : 0 })
    .bindPopup(() => stationCard(it, {}, fuel), { maxWidth: 300, minWidth: 220, autoPanPadding: [16, 16] })
    .addTo(S.pins);
  S.markers.set(it.s.i, m);
  return m;
}

function renderMap() {
  const note = $("map-note");
  if (typeof L === "undefined") {
    note.textContent = "The map couldn't load. Check your connection and reload.";
    note.hidden = false;
    return;
  }
  if (!S.map) {
    S.map = L.map("map").setView([54.4, -2.5], 6);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(S.map);
    S.pins = L.layerGroup().addTo(S.map);
  }
  S.map.invalidateSize();
  S.pins.clearLayers();
  S.markers = new Map();

  const fuel = $("fuel").value;
  const all = (S.lastItems || []).filter((it) => it.s.y != null);
  const items = all.slice(0, MAP_LIMIT);
  const rules = activeRules();
  const mine = new Map(items.map((it) => [it, myPrice(it.s, fuel, rules)]));
  const prices = [...mine.values()].filter((p) => p != null).sort((a, b) => a - b);
  const lo = prices[Math.floor((prices.length - 1) / 3)];
  const hi = prices[Math.ceil(((prices.length - 1) * 2) / 3)];

  for (const it of items) {
    const p = mine.get(it);
    const stale = p != null && isStale(it.s.f[fuel][1]);
    const band = p == null ? "none" : prices.length < 3 || lo === hi ? "mid" : p <= lo ? "low" : p >= hi ? "high" : "mid";
    addPin(it, fuel, rules, stale ? "stale" : band, p);
  }
  if (S.near) {
    L.circleMarker([S.near.lat, S.near.lon], { radius: 7, color: "#fff", weight: 2, fillColor: "#2563eb", fillOpacity: 1 })
      .bindTooltip(S.near.label || "Search centre").addTo(S.pins);
  }

  note.hidden = all.length <= MAP_LIMIT;
  note.textContent = `Showing the ${MAP_LIMIT} ${$("sort").value === "price" ? "cheapest" : "first"} of ${all.length.toLocaleString()} stations. Narrow the search to see the rest.`;

  // Only re-frame the map when the search itself changes, not when you watch a station.
  const key = JSON.stringify([S.near && S.near.query, $("radius").value, $("q").value, [...S.selBrands].sort()]);
  if (key !== S.mapKey) {
    S.mapKey = key;
    if (S.near) S.map.fitBounds(L.latLng(S.near.lat, S.near.lon).toBounds(Number($("radius").value) * 1609.34 * 2));
    else if (items.length) S.map.fitBounds(L.latLngBounds(items.map((it) => [it.s.y, it.s.x])), { padding: [30, 30], maxZoom: 14 });
    else S.map.setView([54.4, -2.5], 6);
  }
}

// ---------------------------------------------------------------- alerts tab
function areaMatches() {
  return new Promise(async (resolve) => {
    const wl = S.wl;
    if (!wl.area_alerts || !wl.postcode) return resolve(null);
    try {
      const g = await geocode(wl.postcode);
      const keys = new Set(wl.brands.map(norm));
      let n = 0;
      for (const s of S.stations) {
        if (s.y == null) continue;
        if (keys.size && ![...keys].some((k) => s.k === k || s.k.startsWith(k))) continue;
        if (miles(g.lat, g.lon, s.y, s.x) <= wl.radius_miles) n++;
      }
      resolve(n);
    } catch { resolve(-1); }
  });
}

async function renderAlerts() {
  const wl = S.wl;
  renderPush();
  renderDiscounts();
  if (typeof renderHistoryCard === "function") renderHistoryCard();
  renderFriendCards();
  $("wl-area").checked = !!wl.area_alerts;
  $("wl-postcode").value = wl.postcode || "";
  const rad = String(wl.radius_miles);
  if (![...$("wl-radius").options].some((o) => o.value === rad)) $("wl-radius").add(new Option(`${rad} mi`, rad));
  $("wl-radius").value = rad;
  const min = String(wl.min_change_pence);
  if (![...$("wl-min").options].some((o) => o.value === min)) $("wl-min").add(new Option(`${min}p`, min));
  $("wl-min").value = min;

  const sel = new Set(wl.brands.map(norm));
  const known = S.brands.slice(0, 24);
  const extras = wl.brands.filter((b) => !known.some((k) => k.key === norm(b))).map((b) => ({ name: b, key: norm(b), count: 0 }));
  $("wl-brands").innerHTML = [...known, ...extras].map((b) => brandChipHtml(b, sel.has(b.key), false)).join("");

  const codes = [...new Set([...S.fuelCodes, ...wl.fuels])];
  $("wl-fuels").innerHTML = codes.map((c) =>
    `<button class="chip" data-code="${esc(c)}" aria-pressed="${wl.fuels.includes(c)}">${esc(fuelName(c))}</button>`).join("")
    || `<span class="muted small">Fuel types appear once price data has loaded.</span>`;

  for (const el of [$("wl-postcode").parentElement, $("wl-brands")]) el.style.opacity = wl.area_alerts ? 1 : 0.5;

  const saved = wl.stations.map((id) => S.byId.get(id) || { i: id, n: "Unknown station", b: "", a: id, t: "", p: "", f: {} });
  $("saved-count").textContent = saved.length ? `(${saved.length})` : "";
  $("saved").innerHTML = saved.length
    ? saved.map((s) => stationCard({ s, d: null }, {}, wl.fuels[0])).join("")
    : `<div class="empty small">No saved stations yet.</div>`;

  const total = new Set(wl.stations).size;
  $("alert-count").textContent = total + (wl.area_alerts && wl.postcode ? "+" : "");
  updateSavebar();

  const preview = $("area-preview");
  if (!wl.area_alerts) preview.textContent = "Area alerts are off.";
  else if (!wl.postcode) preview.textContent = "Enter a postcode to turn on area alerts.";
  else {
    preview.textContent = "Counting stations…";
    const n = await areaMatches();
    preview.textContent = n == null ? "" : n < 0 ? "Couldn't find that postcode." : `${n} station${n === 1 ? "" : "s"} match right now.`;
  }
}

// ---------------------------------------------------------------- web push
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function b64uToBytes(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function bytesToB64u(buf) {
  let bin = ""; new Uint8Array(buf).forEach((x) => (bin += String.fromCharCode(x)));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function deviceName() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Windows/.test(ua) ? "Windows"
    : /Mac/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "device";
  const br = /Edg\//.test(ua) ? "Edge" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${br} on ${os}`;
}

async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

async function renderPush() {
  const box = $("push-status");
  const key = S.meta.vapid_public_key;
  const list = S.wl.push || [];
  const sub = await currentSubscription().catch(() => null);
  const here = sub && list.some((d) => d.endpoint === sub.endpoint);

  if (!pushSupported()) {
    box.innerHTML = `<p class="small muted">This browser can't receive notifications. On Android, use Chrome.</p>`;
  } else if (!key) {
    box.innerHTML = `<p class="small muted">Notifications become available after the next price check.</p>`;
  } else if (Notification.permission === "denied") {
    box.innerHTML = `<p class="small error">Notifications are blocked for this site. In Chrome, tap the icon left of the address bar,
      then <b>Permissions → Notifications → Allow</b>, and reload.</p>`;
  } else if (here) {
    box.innerHTML = `<p class="ok small">✓ This device gets price alerts.</p>
      <div><button class="btn ghost" id="push-off">Turn off on this device</button></div>`;
  } else {
    box.innerHTML = `<div><button class="btn primary" id="push-on">🔔 Turn on notifications on this device</button></div>`;
  }
  $("push-devices").innerHTML = list.length
    ? `<p class="small muted" style="margin:4px 0 0">Devices getting alerts:</p>` + list.map((d, i) => `<div class="device">
        <span>${esc(d.device || "Device")}${sub && d.endpoint === sub.endpoint ? " <b>(this one)</b>" : ""}
        <span class="muted small">· added ${esc((d.added || "").slice(0, 10))}</span></span>
        <button class="x" data-i="${i}" aria-label="Remove">✕</button></div>`).join("")
    : "";
}

async function pushOn() {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { toast("Notifications weren't allowed."); return renderPush(); }
    const reg = await navigator.serviceWorker.ready;
    const key = b64uToBytes(S.meta.vapid_public_key);
    let sub = await reg.pushManager.getSubscription();
    const old = sub && sub.options && sub.options.applicationServerKey;
    if (sub && old && bytesToB64u(old) !== S.meta.vapid_public_key) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const j = sub.toJSON();
    S.wl.push = (S.wl.push || []).filter((d) => d.endpoint !== j.endpoint);
    S.wl.push.push({ endpoint: j.endpoint, keys: j.keys, device: deviceName(), added: new Date().toISOString().slice(0, 10) });
    changed();
    toast("Notifications on. Tap Save to start getting alerts here.", 4000);
  } catch (e) {
    toast(`Couldn't turn on notifications: ${e.message}`, 6000);
  }
}

async function pushOff() {
  const sub = await currentSubscription().catch(() => null);
  if (sub) {
    S.wl.push = (S.wl.push || []).filter((d) => d.endpoint !== sub.endpoint);
    await sub.unsubscribe().catch(() => {});
  }
  changed();
  toast("Notifications off for this device. Tap Save to keep the change.");
}

function fmtDate(iso) {
  return iso ? new Date(iso + "T12:00:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }) : "";
}

function renderDiscounts() {
  const list = S.wl.discounts || [];
  const brandOpts = (sel) => [...new Set([...S.brands.map((b) => b.name), ...(sel ? [sel] : [])])]
    .map((n) => `<option ${n === sel ? "selected" : ""}>${esc(n)}</option>`).join("");
  const fuelLabel = (f) => (!f || f === "*" ? "All fuels" : fuelName(f));
  $("disc-list").innerHTML = list.length ? list.map((r, i) => `
    <div class="disc-row ${expired(r) ? "expired" : ""}" data-i="${i}">
      <div class="disc-head"><b>${esc(r.brand)}</b> · ${esc(fuelLabel(r.fuel))}
        ${expired(r) ? `<span class="tag-exp">Ended ${esc(fmtDate(r.until))}: enter the new offer</span>` : ""}
        <button class="x" data-del="${i}" aria-label="Remove discount">✕</button></div>
      <div class="row">
        <select data-f="type" aria-label="Discount type">
          <option value="off" ${!r.type || r.type === "off" ? "selected" : ""}>pence off</option>
          <option value="price" ${r.type === "price" ? "selected" : ""}>fixed price inc VAT</option>
          <option value="price_ex" ${r.type === "price_ex" ? "selected" : ""}>fixed price ex VAT</option>
        </select>
        <input data-f="pence" type="number" step="0.01" min="0" inputmode="decimal" value="${esc(r.pence)}" aria-label="Amount in pence">
        <span class="muted small">p/litre${r.type === "price_ex" && validRule(r)
          ? ` <b class="incvat">= ${offerPrice(r, 0).toFixed(1)}p inc ${VAT_PERCENT}% VAT</b>` : ""}</span>
        <label class="lbl small">until <input data-f="until" type="date" value="${esc(r.until || "")}"></label>
      </div>
    </div>`).join("") : `<div class="empty small">No discounts yet.</div>`;
  $("d-brand").innerHTML = brandOpts("Esso");
  $("d-fuel").innerHTML = `<option value="*">All fuels</option>` +
    S.fuelCodes.map((c) => `<option value="${esc(c)}" ${c === "B7_STANDARD" ? "selected" : ""}>${esc(fuelName(c))}</option>`).join("");

  // Search-tab switch and reminders
  const any = list.some(validRule);
  $("use-disc-wrap").hidden = !any;
  $("use-disc").checked = S.useDisc;
  const old = list.filter((r) => validRule(r) && expired(r));
  $("disc-note").hidden = !old.length;
  $("disc-note").innerHTML = old.map((r) =>
    `⚠ Your ${esc(r.brand)} ${esc(fuelLabel(r.fuel).toLowerCase())} offer ended ${esc(fmtDate(r.until))}. Update it in <b>My alerts</b>.`).join("<br>");
}

function dirty() { return JSON.stringify(S.wl) !== S.wlSaved; }
function updateSavebar() { $("savebar").hidden = !dirty(); }
function changed() { renderAlerts(); renderResults(); }

function toggleStation(id) {
  const i = S.wl.stations.indexOf(id);
  if (i >= 0) S.wl.stations.splice(i, 1); else S.wl.stations.push(id);
  toast(i >= 0 ? "Removed from alerts. Tap Save to keep the change." : "Added to alerts. Tap Save to keep the change.");
  changed();
}

function alertForSearch() {
  if (!S.near) return;
  S.wl.area_alerts = true;
  S.wl.postcode = S.near.label || $("near").value.trim();
  S.wl.radius_miles = Number($("radius").value);
  S.wl.brands = S.brands.filter((b) => S.selBrands.has(b.key)).map((b) => b.name);
  const fuel = $("fuel").value;
  if (fuel && !S.wl.fuels.includes(fuel)) S.wl.fuels.push(fuel);
  changed();
  const br = S.wl.brands.length ? ` ${S.wl.brands.join(", ")}` : "";
  toast(`Area alert set:${br} stations within ${S.wl.radius_miles} mi of ${S.wl.postcode}. Tap Save to keep it.`, 4000);
}

function utf8b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = ""; bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

async function save() {
  if (S.friend) return friendSave();
  const body = JSON.stringify(S.wl, null, 2) + "\n";
  const tok = store.get("gh_token");
  const repo = S.meta.repo, branch = S.meta.branch || "main";
  if (!tok || !repo) {
    $("manual-json").value = body;
    $("edit-link").href = repo ? `https://github.com/${repo}/edit/${branch}/watchlist.json` : "#";
    $("manual").showModal();
    return;
  }
  $("save").disabled = true; $("save").textContent = "Saving…";
  try {
    const url = `https://api.github.com/repos/${repo}/contents/watchlist.json`;
    const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${tok}` };
    // Always fetch the latest sha so we don't fail when the file changed elsewhere.
    const cur = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers, cache: "no-store" });
    const sha = cur.ok ? (await cur.json()).sha : undefined;
    const r = await fetch(url, {
      method: "PUT", headers,
      body: JSON.stringify({ message: "Update fuel alerts from the app", content: utf8b64(body), sha, branch }),
    });
    if (!r.ok) {
      const e = await r.json().catch(() => ({}));
      throw new Error(r.status === 401 || r.status === 403 ? "GitHub rejected the token. Check it has Contents: write on this repo." : (e.message || `HTTP ${r.status}`));
    }
    S.wlSha = (await r.json()).content?.sha;
    S.wlSaved = JSON.stringify(S.wl);
    updateSavebar();
    toast("Saved ✓ Alerts update within a minute or two.");
    if (typeof renderLog === "function") { renderLog(); resendPending(); }
  } catch (e) {
    toast(`Couldn't save: ${e.message}`, 6000);
  } finally {
    $("save").disabled = false; $("save").textContent = "Save";
  }
}

// ---------------------------------------------------------------- events
function wire() {
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((x) => { x.classList.toggle("active", x === t); x.setAttribute("aria-selected", x === t); });
    document.querySelectorAll(".panel").forEach((p) => { p.hidden = p.id !== `tab-${t.dataset.tab}`; });
    if (t.dataset.tab === "trip" && typeof renderTripForm === "function") renderTripForm();
    if (t.dataset.tab === "log" && typeof renderLog === "function") renderLog();
    store.set("tab", t.dataset.tab);
    window.scrollTo(0, 0);
  }));

  let qt;
  $("q").addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(() => { S.shown = PAGE; renderResults(); }, 150); });
  $("near").addEventListener("change", applyNear);
  $("near").addEventListener("keydown", (e) => { if (e.key === "Enter") $("near").blur(); });
  $("fuel").addEventListener("change", () => store.set("fuel_choice", $("fuel").value));
  for (const id of ["radius", "fuel", "sort"]) $(id).addEventListener("change", () => { S.shown = PAGE; renderResults(); });
  $("more").addEventListener("click", () => { S.shown += PAGE; renderResults(); });
  document.querySelectorAll(".vt").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));

  $("locate").addEventListener("click", () => {
    if (!navigator.geolocation) return toast("Location isn't available in this browser.");
    navigator.geolocation.getCurrentPosition(async (pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      let label = "";
      try {
        const r = await fetch(`https://api.postcodes.io/postcodes?lon=${lon}&lat=${lat}&limit=1`);
        label = (await r.json()).result?.[0]?.postcode || "";
      } catch {}
      $("near").value = label || `${lat.toFixed(4)},${lon.toFixed(4)}`;
      S.near = { lat, lon, label, query: $("near").value };
      $("near-error").hidden = true;
      $("alert-search").disabled = !label;
      S.shown = PAGE; renderResults();
    }, () => toast("Couldn't get your location."), { timeout: 10000 });
  });

  $("brand-chips").addEventListener("click", (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    const k = c.dataset.key;
    S.selBrands.has(k) ? S.selBrands.delete(k) : S.selBrands.add(k);
    c.setAttribute("aria-pressed", S.selBrands.has(k));
    S.shown = PAGE; renderResults();
  });

  document.addEventListener("click", (e) => {
    const b = e.target.closest(".star"); if (b) toggleStation(b.dataset.id);
    const g = e.target.closest("[data-goto]"); if (g) gotoStation(g.dataset.goto);
    const n = e.target.closest("[data-nav]"); if (n) chooseNav(n.dataset.nav);
    if (e.target.closest("[data-close-nav]")) $("nav-choose").close();
  });
  $("alert-search").addEventListener("click", alertForSearch);

  // Alerts tab
  $("wl-area").addEventListener("change", (e) => { S.wl.area_alerts = e.target.checked; changed(); });
  $("wl-postcode").addEventListener("change", (e) => { S.wl.postcode = e.target.value.trim().toUpperCase(); changed(); });
  $("wl-radius").addEventListener("change", (e) => { S.wl.radius_miles = Number(e.target.value); changed(); });
  $("wl-min").addEventListener("change", (e) => { S.wl.min_change_pence = Number(e.target.value); changed(); });
  $("wl-brands").addEventListener("click", (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    const k = c.dataset.key;
    const i = S.wl.brands.findIndex((b) => norm(b) === k);
    if (i >= 0) S.wl.brands.splice(i, 1);
    else S.wl.brands.push((S.brands.find((b) => b.key === k) || { name: c.textContent }).name);
    changed();
  });
  $("wl-fuels").addEventListener("click", (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    const code = c.dataset.code, i = S.wl.fuels.indexOf(code);
    if (i >= 0) S.wl.fuels.splice(i, 1); else S.wl.fuels.push(code);
    changed();
  });

  $("save").addEventListener("click", save);

  // Discounts
  $("disc-list").addEventListener("change", (e) => {
    const row = e.target.closest(".disc-row"); const f = e.target.dataset.f;
    if (!row || !f) return;
    const r = S.wl.discounts[Number(row.dataset.i)];
    if (f === "pence") r.pence = e.target.value === "" ? "" : Number(e.target.value);
    else if (f === "until") { if (e.target.value) r.until = e.target.value; else delete r.until; }
    else r[f] = e.target.value;
    changed();
  });
  $("disc-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-del]"); if (!b) return;
    S.wl.discounts.splice(Number(b.dataset.del), 1);
    changed();
  });
  $("d-add").addEventListener("click", () => {
    const amount = $("d-amount").value;
    if (amount === "" || !isFinite(Number(amount))) { toast("Enter the amount in pence."); return; }
    const r = { brand: $("d-brand").value, fuel: $("d-fuel").value, type: $("d-type").value, pence: Number(amount) };
    if ($("d-until").value) r.until = $("d-until").value;
    S.wl.discounts = [...(S.wl.discounts || []), r];
    $("d-amount").value = ""; $("d-until").value = "";
    document.querySelector(".disc-add").open = false;
    changed();
    toast("Discount added. Tap Save to keep it.");
  });
  $("use-disc").addEventListener("change", (e) => {
    S.useDisc = e.target.checked; store.set("use_disc", S.useDisc ? "1" : "0");
    S.shown = PAGE; renderResults();
  });
  $("push-status").addEventListener("click", (e) => {
    if (e.target.id === "push-on") pushOn();
    if (e.target.id === "push-off") pushOff();
  });
  $("push-devices").addEventListener("click", (e) => {
    const b = e.target.closest(".x"); if (!b) return;
    S.wl.push.splice(Number(b.dataset.i), 1);
    changed();
  });
  if (pushSupported()) navigator.serviceWorker.register("sw.js").catch(() => {});
  $("discard").addEventListener("click", () => { S.wl = JSON.parse(S.wlSaved); changed(); });
  window.addEventListener("beforeunload", (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ""; } });

  $("lock").addEventListener("cancel", (e) => e.preventDefault()); // can't dismiss without the password

  // Settings
  $("settings-btn").addEventListener("click", () => { $("token").value = store.get("gh_token") || ""; $("settings").showModal(); });
  $("nav-app").value = navPref();
  $("nav-app").addEventListener("change", (e) => {
    store.set("nav_app", e.target.value);
    renderResults(); renderAlerts();
    if (S.map) S.map.closePopup();
    toast(e.target.value === "ask" ? "Navigate will ask which app to use." : `Navigate will open ${NAV_APPS[e.target.value].name}.`);
  });
  $("settings").addEventListener("close", () => {
    const v = $("settings").returnValue;
    if (v === "save") { store.set("gh_token", $("token").value.trim() || null); toast("Token saved in this browser."); }
    if (v === "clear") { store.set("gh_token", null); toast("Token removed."); }
    if (v === "forget") { store.set("site_pw", null); location.reload(); }
  });
  $("copy-json").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("manual-json").value); toast("Copied."); }
    catch { $("manual-json").select(); }
  });

  const tab = store.get("tab");
  if (tab === "alerts" || tab === "trip" || tab === "log") document.querySelector(`.tab[data-tab="${tab}"]`).click();
}

// Start once every script (history.js, friends.js) has loaded.
document.addEventListener("DOMContentLoaded", () => { wire(); wireFriends(); load(); });
