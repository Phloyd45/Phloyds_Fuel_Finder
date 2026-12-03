"use strict";
// Trip tab: is a detour for cheaper fuel worth it?
// Total cost at a station = litres bought × your price + fuel burned on the detour × your price,
// where detour = road miles (from → station → to) − road miles (from → to).

const LITRES_PER_UK_GALLON = 4.54609;
const OSRM = "https://router.project-osrm.org"; // free OpenStreetMap routing (light personal use)
const ROAD_FACTOR = 1.25;                         // straight line → road miles, used only if routing fails
const TRIP_CHEAPEST = 30;                         // corridor stations sent for routing (plus your pinned ones)
const T = { inited: false, pinned: [], rows: null, showAll: false };

const tripPrefs = () => { try { return JSON.parse(store.get("trip") || "{}"); } catch { return {}; } };
function saveTripPrefs() {
  const p = tripPrefs();
  const vehicleFuel = { ...(p.vehicleFuel || {}) };
  if ($("t-vehicle").value) vehicleFuel[$("t-vehicle").value] = $("t-fuel").value;
  store.set("trip", JSON.stringify({
    from: $("t-from").value.trim(), to: $("t-to").value.trim(), fuel: $("t-fuel").value,
    litres: $("t-litres").value, mpg: $("t-mpg").value, corridor: $("t-corridor").value, pinned: T.pinned,
    vehicle: $("t-vehicle").value, ret: $("t-return").checked, vehicleFuel,
  }));
}

// ---------------------------------------------------------------- your vehicles' real economy (from the Log)
const RECENT_FILLS = 10;

function economy(list) {
  const mi = list.reduce((a, e) => a + e.mi, 0), l = list.reduce((a, e) => a + e.l, 0), amt = list.reduce((a, e) => a + e.amt, 0);
  return { n: list.length, mpg: l > 0 ? mi / (l / LITRES_PER_UK_GALLON) : null, ppm: mi > 0 ? (amt * 100) / mi : null };
}

// Average MPG and pence per mile for one vehicle: all fill-ups, and the most recent ones.
function vehicleStats(v) {
  if (typeof LG === "undefined") return null;
  const fills = Object.values(LG.entries).filter((e) => !e.del && e.v === v && e.mi > 0 && e.l > 0)
    .sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : b.u - a.u));
  if (!fills.length) return null;
  return { all: economy(fills), recent: economy(fills.slice(0, RECENT_FILLS)) };
}

function renderVehicles() {
  const vs = typeof vehicles === "function" ? vehicles() : [];
  const cur = $("t-vehicle").value || tripPrefs().vehicle || "";
  $("t-vehicle").innerHTML = `<option value="">Not from my log</option>` + vs.map((v) => {
    const st = vehicleStats(v);
    return `<option value="${esc(v)}" ${v === cur ? "selected" : ""}>${esc(v)}${st && st.recent.mpg ? ` (${st.recent.mpg.toFixed(1)} mpg)` : ""}</option>`;
  }).join("");
  if (!vs.includes(cur)) $("t-vehicle").value = "";
  applyVehicle(false);
}

// Fill the mpg (and remembered fuel) from the chosen vehicle's log.
function applyVehicle(fromUser) {
  const v = $("t-vehicle").value, st = v ? vehicleStats(v) : null, hint = $("t-vhint");
  if (!st || !st.recent.mpg) { hint.hidden = true; return; }
  if (fromUser || !tripPrefs().mpg || tripPrefs().vehicle === v) $("t-mpg").value = st.recent.mpg.toFixed(1);
  const fuel = (tripPrefs().vehicleFuel || {})[v];
  if (fromUser && fuel && S.fuelCodes.includes(fuel)) $("t-fuel").value = fuel;
  hint.hidden = false;
  hint.textContent = `${v}: ${st.recent.mpg.toFixed(1)} mpg over your last ${st.recent.n} fill-up${st.recent.n === 1 ? "" : "s"}` +
    (st.all.n > st.recent.n ? ` (${st.all.mpg.toFixed(1)} mpg over all ${st.all.n})` : "") +
    (st.recent.ppm ? `, costing ${st.recent.ppm.toFixed(1)}p a mile.` : ".");
}

function renderTripForm() {
  if (!S.wl || !S.stations.length) return; // drawn again once data has loaded
  const p = tripPrefs();
  if (!T.inited) {
    T.inited = true;
    $("t-from").value = p.from ?? (S.wl.postcode || "");
    $("t-to").value = p.to || "";
    $("t-litres").value = p.litres || 40;
    $("t-mpg").value = p.mpg || 45;
    $("t-return").checked = !!p.ret;
    $("t-corridor").value = p.corridor || "2";
    T.pinned = Array.isArray(p.pinned) ? p.pinned.filter((id) => S.byId.has(id)) : [];
  }
  const want = $("t-fuel").value || p.fuel || $("fuel").value || "E10";
  $("t-fuel").innerHTML = S.fuelCodes.map((c) => `<option value="${esc(c)}">${esc(fuelName(c))}</option>`).join("");
  if (S.fuelCodes.includes(want)) $("t-fuel").value = want;
  renderVehicles();
  renderPinned();
}

// ---------------------------------------------------------------- picking stations to compare
function stationTitle(s) {
  return [s.b && !norm(s.n).includes(norm(s.b)) ? s.b : "", s.n].filter(Boolean).join(" ") || "Station";
}

function renderPinned() {
  $("t-pinned").innerHTML = T.pinned.map((id) => {
    const s = S.byId.get(id);
    return s ? `<button class="chip" aria-pressed="true" data-unpin="${esc(id)}" title="Remove">📌 ${esc(stationTitle(s))}${s.t ? `, ${esc(s.t)}` : ""} ✕</button>` : "";
  }).join("");
}

function suggestStations() {
  const q = $("t-add").value.trim().toLowerCase();
  if (q.length < 2) { $("t-suggest").innerHTML = ""; return; }
  const terms = q.split(/\s+/);
  const hits = S.stations.filter((s) => !T.pinned.includes(s.i) && terms.every((t) => s.h.includes(t))).slice(0, 6);
  $("t-suggest").innerHTML = hits.length
    ? hits.map((s) => `<button class="chip" data-pin="${esc(s.i)}">＋ ${esc(stationTitle(s))}${s.t ? `, ${esc(s.t)}` : ""} <span class="n">${esc(s.p)}</span></button>`).join("")
    : `<span class="muted small">No stations match.</span>`;
}

// ---------------------------------------------------------------- geometry & routing
async function placeFrom(text) {
  const m = text.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (m) return { lat: Number(m[1]), lon: Number(m[2]), label: "your location" };
  return geocode(text);
}

// Miles from point p to the straight line a→b (good enough to pick stations "along the way").
function offRoute(p, a, b) {
  const k = 3958.8 * Math.PI / 180, cos = Math.cos(a.lat * Math.PI / 180);
  const xy = (q) => [(q.lon - a.lon) * k * cos, (q.lat - a.lat) * k];
  const [px, py] = xy(p), [bx, by] = xy(b);
  const len2 = bx * bx + by * by;
  const t = len2 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  return Math.hypot(px - t * bx, py - t * by);
}

async function roadTable(A, B, list) {
  const pts = [A, B, ...list.map((c) => ({ lat: c.s.y, lon: c.s.x }))];
  const coords = pts.map((p) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(";");
  const st = list.map((_, i) => i + 2);
  try {
    const url = `${OSRM}/table/v1/driving/${coords}?sources=${[0, ...st].join(";")}&destinations=${[1, ...st].join(";")}&annotations=distance,duration`;
    const r = await fetch(url);
    const j = await r.json();
    if (j.code !== "Ok") throw new Error(j.message || j.code);
    const mi = (m) => (m == null ? null : m / 1609.34), min = (s) => (s == null ? null : s / 60);
    return {
      estimated: false,
      ab: { mi: mi(j.distances[0][0]), min: min(j.durations[0][0]) },
      legs: list.map((_, i) => ({
        toS: { mi: mi(j.distances[0][i + 1]), min: min(j.durations[0][i + 1]) },
        fromS: { mi: mi(j.distances[i + 1][0]), min: min(j.durations[i + 1][0]) },
      })),
    };
  } catch {
    // Routing unavailable: estimate road miles from straight-line distance, at an average 30 mph.
    const road = (p, q) => miles(p.lat, p.lon, q.lat, q.lon) * ROAD_FACTOR;
    const leg = (p, q) => ({ mi: road(p, q), min: (road(p, q) / 30) * 60 });
    return {
      estimated: true,
      ab: leg(A, B),
      legs: list.map((c) => { const S2 = { lat: c.s.y, lon: c.s.x }; return { toS: leg(A, S2), fromS: leg(S2, B) }; }),
    };
  }
}

// ---------------------------------------------------------------- compare
async function compareTrip() {
  const err = $("t-error"); err.hidden = true;
  const fuel = $("t-fuel").value;
  const litres = Number($("t-litres").value), mpg = Number($("t-mpg").value), corridor = Number($("t-corridor").value);
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  if (!$("t-from").value.trim() || !$("t-to").value.trim()) return fail("Enter where you're starting from and going to.");
  if (!(litres > 0)) return fail("Enter how many litres you'll buy.");
  if (!(mpg > 0)) return fail("Enter your car's miles per gallon.");
  saveTripPrefs();
  $("t-go").disabled = true; $("t-go").textContent = "Working it out…";
  try {
    let A, B;
    try { A = await placeFrom($("t-from").value); } catch { return fail(`Couldn't find "${$("t-from").value}".`); }
    try { B = await placeFrom($("t-to").value); } catch { return fail(`Couldn't find "${$("t-to").value}".`); }

    const rules = activeRules();
    const priced = (s) => myPrice(s, fuel, rules);
    let list = S.stations
      .filter((s) => s.y != null && !s.c && priced(s) != null && offRoute({ lat: s.y, lon: s.x }, A, B) <= corridor)
      .map((s) => ({ s, price: priced(s), pinned: false }))
      .sort((a, b) => a.price - b.price).slice(0, TRIP_CHEAPEST);
    for (const id of T.pinned) {
      const s = S.byId.get(id); if (!s) continue;
      const hit = list.find((c) => c.s.i === id);
      if (hit) hit.pinned = true;
      else list.push({ s, price: priced(s), pinned: true });
    }
    const missing = list.filter((c) => c.price == null);
    list = list.filter((c) => c.price != null);

    const road = await roadTable(A, B, list);
    const lpm = LITRES_PER_UK_GALLON / mpg; // litres per mile
    const rows = list.map((c, i) => {
      const L = road.legs[i];
      if (L.toS.mi == null || L.fromS.mi == null) return null;
      const detour = Math.max(0, L.toS.mi + L.fromS.mi - road.ab.mi);
      const extraMin = Math.max(0, L.toS.min + L.fromS.min - road.ab.min);
      const fuelCost = (litres * c.price) / 100;
      const detourCost = (detour * lpm * c.price) / 100;
      return { ...c, detour, extraMin, fuelCost, detourCost, total: fuelCost + detourCost };
    }).filter(Boolean).sort((a, b) => a.total - b.total);
    T.rows = rows; T.showAll = false;
    const vehicle = $("t-vehicle").value;
    T.ctx = { A, B, fuel, litres, mpg, estimated: road.estimated, abMi: road.ab.mi, abMin: road.ab.min, missing, corridor,
      vehicle, vstats: vehicle ? vehicleStats(vehicle) : null, ret: $("t-return").checked };
    renderTrip();
  } finally {
    $("t-go").disabled = false; $("t-go").textContent = "Compare stations";
  }
}

const gbp = (v) => `£${v.toFixed(2)}`;
const signGbp = (v) => (Math.abs(v) < 0.005 ? "same" : `${v > 0 ? "+" : "−"}£${Math.abs(v).toFixed(2)}`);

function viaUrl(c) {
  const { A, B } = T.ctx;
  const pref = navPref();
  if (pref === "google" || pref === "ask")
    return `https://www.google.com/maps/dir/?api=1&origin=${A.lat},${A.lon}&destination=${B.lat},${B.lon}&waypoints=${c.s.y},${c.s.x}&travelmode=driving`;
  return navUrl(c.s, pref); // Waze and Apple Maps can't add a stop by link: go to the station
}

// What the journey itself costs in fuel: at today's prices, and at your own recent cost per mile.
function journeyCard(rows, ctx) {
  if (ctx.abMi == null) return "";
  const miles = ctx.abMi * (ctx.ret ? 2 : 1), mins = ctx.abMin * (ctx.ret ? 2 : 1);
  const litresNeeded = (miles * LITRES_PER_UK_GALLON) / ctx.mpg;
  const price = rows.length ? rows[0].price : null; // best price for you on the route
  const atPump = price != null ? (litresNeeded * price) / 100 : null;
  const ppm = ctx.vstats && ctx.vstats.recent.ppm;
  const fromLog = ppm ? (miles * ppm) / 100 : null;
  const who = ctx.vehicle ? `your ${esc(ctx.vehicle)} (${ctx.mpg.toFixed(1)} mpg)` : `a car doing ${ctx.mpg} mpg`;
  return `<div class="card journey">
      <p class="small muted" style="margin:0">Journey ${ctx.ret ? "there and back" : "one way"}: ${miles.toFixed(1)} mi, about
        ${mins >= 90 ? `${Math.floor(mins / 60)} h ${Math.round(mins % 60)} min` : `${Math.round(mins)} min`}</p>
      <div class="tiles">
        <div class="tile"><span>Fuel needed</span><b>${litresNeeded.toFixed(1)} L</b></div>
        ${atPump != null ? `<div class="tile"><span>At today's prices</span><b>${gbp(atPump)}</b></div>` : ""}
        ${fromLog != null ? `<div class="tile"><span>At your usual ${ppm.toFixed(1)}p/mile</span><b>${gbp(fromLog)}</b></div>` : ""}
      </div>
      <p class="small muted" style="margin:0">For ${who}${price != null ? `, buying at ${price.toFixed(1)}p/L (the best price for you on the route)` : ""}.
        ${fromLog != null ? `The second figure uses what you actually paid per mile over your last ${ctx.vstats.recent.n} fill-ups.` : ""}</p>
    </div>`;
}

function renderTrip() {
  const rows = T.rows, ctx = T.ctx, out = $("t-result");
  if (!rows || !rows.length) {
    out.innerHTML = journeyCard([], ctx) + `<div class="card empty">No stations selling ${esc(shortFuel(ctx.fuel).toLowerCase())}
      within ${ctx.corridor} mi of the route. Try a wider search or add a station by name.</div>`;
    return;
  }
  const best = rows[0];
  const lines = [];
  // Your picks head to head (e.g. Shell Banbury vs Esso Ermont Way)
  const picks = rows.filter((r) => r.pinned);
  if (picks.length >= 2) {
    const [win, ...rest] = picks;
    lines.push(`<b>Of your picks:</b> ${esc(stationTitle(win.s))} saves ` + rest.map((c) =>
      `<b>${gbp(c.total - win.total)}</b> over ${esc(stationTitle(c.s))}`).join(", ") + ` on this trip.`);
  }
  // Pinned stations vs the best
  for (const c of rows.filter((r) => r.pinned && r !== best)) {
    lines.push(`<b>${esc(stationTitle(c.s))}</b> would cost <b>${gbp(c.total - best.total)} more</b>
      (${c.price.toFixed(1)}p/L, ${c.detour.toFixed(1)} mi detour).`);
  }
  // The cheapest price isn't always the best choice
  const cheapest = [...rows].sort((a, b) => a.price - b.price)[0];
  if (cheapest !== best && !cheapest.pinned) {
    lines.push(`The cheapest price, ${cheapest.price.toFixed(1)}p at ${esc(stationTitle(cheapest.s))}, ends up
      <b>${gbp(cheapest.total - best.total)} dearer</b> because of its ${cheapest.detour.toFixed(1)} mi detour.`);
  }
  for (const c of ctx.missing) lines.push(`${esc(stationTitle(c.s))} doesn't list ${esc(shortFuel(ctx.fuel).toLowerCase())}.`);

  const shown = T.showAll ? rows : rows.slice(0, 10);
  out.innerHTML = journeyCard(rows, ctx) + `
    <div class="card trip-best">
      <p class="small muted" style="margin:0">Best for ${ctx.litres} L of ${esc(shortFuel(ctx.fuel).toLowerCase())} on your
        ${ctx.abMi.toFixed(1)} mi, ${Math.round(ctx.abMin)} min trip</p>
      <h2 style="margin:4px 0">${best.pinned ? "📌 " : ""}${esc(stationTitle(best.s))}${best.s.t ? `, ${esc(best.s.t)}` : ""}</h2>
      <p class="trip-total"><b>${gbp(best.total)}</b> <span class="muted small">${best.detour < 0.05
        ? `for ${ctx.litres} L at ${best.price.toFixed(1)}p/L, on your route with no detour`
        : `= ${gbp(best.fuelCost)} fuel (${best.price.toFixed(1)}p/L) + ${gbp(best.detourCost)} for a
           ${best.detour.toFixed(1)} mi detour (+${Math.round(best.extraMin)} min)`}</span></p>
      ${lines.length ? `<ul class="trip-notes">${lines.map((l) => `<li>${l}</li>`).join("")}</ul>` : ""}
      <div class="st-actions" style="margin-top:8px">
        <a class="act" href="${esc(viaUrl(best))}" target="_blank" rel="noopener">🧭 Go via here</a>
        <button class="act" data-goto="${esc(best.s.i)}">🗺 Map</button>
      </div>
    </div>
    <div class="card">
      <h2>All ${rows.length} compared</h2>
      <div class="trip-table" role="table">
        <div class="trip-row head" role="row"><span>Station · detour</span><span>Price</span><span>Total</span><span>vs best</span></div>
        ${shown.map((c, i) => `<div class="trip-row${i === 0 ? " best" : ""}" role="row">
          <span>${c.pinned ? "📌 " : ""}<b>${esc(stationTitle(c.s))}</b>${c.s.t ? `<span class="muted">, ${esc(c.s.t)}</span>` : ""}<br>
            <span class="muted small">${c.detour < 0.05 ? "on your route" : `+${c.detour.toFixed(1)} mi, +${Math.round(c.extraMin)} min (${gbp(c.detourCost)} fuel)`}</span></span>
          <span class="num">${c.price.toFixed(1)}p</span>
          <span class="num"><b>${gbp(c.total)}</b></span>
          <span class="num ${i ? "worse" : "good"}">${i ? signGbp(c.total - best.total) : "best"}</span>
        </div>`).join("")}
      </div>
      ${rows.length > shown.length ? `<button class="btn ghost wide" id="t-more" style="margin-top:8px">Show all ${rows.length}</button>` : ""}
      <p class="muted small" style="margin-bottom:0">Detour fuel is costed at that station's price for a car doing ${ctx.mpg} mpg.
        Prices include your discounts. ${ctx.estimated
          ? "⚠ Road distances are estimated (the routing service didn't answer), so treat small differences with care."
          : "Road distances from OSRM using OpenStreetMap."} Your time isn't costed.</p>
    </div>`;
}

// ---------------------------------------------------------------- events
$("t-go").addEventListener("click", compareTrip);
$("t-vehicle").addEventListener("change", () => { applyVehicle(true); saveTripPrefs(); });
$("t-return").addEventListener("change", () => { saveTripPrefs(); if (T.rows) { T.ctx.ret = $("t-return").checked; renderTrip(); } });
for (const id of ["t-from", "t-to"]) $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") compareTrip(); });
$("t-add").addEventListener("input", suggestStations);
$("t-suggest").addEventListener("click", (e) => {
  const b = e.target.closest("[data-pin]"); if (!b) return;
  T.pinned.push(b.dataset.pin); $("t-add").value = ""; $("t-suggest").innerHTML = "";
  renderPinned(); saveTripPrefs();
});
$("t-pinned").addEventListener("click", (e) => {
  const b = e.target.closest("[data-unpin]"); if (!b) return;
  T.pinned = T.pinned.filter((id) => id !== b.dataset.unpin); renderPinned(); saveTripPrefs();
});
$("t-result").addEventListener("click", (e) => { if (e.target.id === "t-more") { T.showAll = true; renderTrip(); } });
$("t-locate").addEventListener("click", () => {
  if (!navigator.geolocation) return toast("Location isn't available in this browser.");
  navigator.geolocation.getCurrentPosition((pos) => {
    $("t-from").value = `${pos.coords.latitude.toFixed(5)},${pos.coords.longitude.toFixed(5)}`;
  }, () => toast("Couldn't get your location."), { timeout: 10000 });
});
