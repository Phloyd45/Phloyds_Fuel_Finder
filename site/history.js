"use strict";
// Price history: per-station step chart (one line per fuel), a table of changes, and CSV export.
// Data comes from the encrypted bundle as S.history = {node_id: {fuel: [[timestamp, pence], ...]}}.

// Colour follows the fuel, never its rank (slots from the validated categorical palette).
const FUEL_SLOT = { E10: 1, E5: 2, B7_STANDARD: 3, B7_PREMIUM: 4, B10: 5, HVO: 6 };
const fuelColor = (c) => `var(--series-${FUEL_SLOT[c] || 7})`;
const RANGES = [["30", "30 days"], ["90", "90 days"], ["365", "1 year"], ["all", "All"]];
const HS = { id: null, range: store.get("hist_range") || "90", series: [], geom: null };

const tsMs = (ts) => Date.parse(ts.length <= 16 ? ts + "Z" : ts);
const fmtDay = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const fmtWhen = (ms) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).replace(",", "");

function hasHistory(id) {
  const h = S.history && S.history[id];
  return !!h && Object.values(h).some((pts) => pts.length);
}

function historyFuels(id) {
  const h = S.history[id] || {};
  return Object.keys(h).filter((c) => h[c].length)
    .sort((a, b) => (FUEL_SLOT[a] || 99) - (FUEL_SLOT[b] || 99));
}

function openHistory(id) {
  HS.id = id;
  const s = S.byId.get(id);
  $("hist-title").textContent = s ? [s.b && !norm(s.n).includes(norm(s.b)) ? s.b : "", s.n].filter(Boolean).join(" ") : "Price history";
  $("hist-sub").textContent = s ? [s.a, s.t, s.p].filter(Boolean).join(", ") : "";
  $("hist").showModal();
  renderHistory();
}

// Build visible step series for the chosen range: carry the price in force at the range start,
// then each change, then extend to now.
function buildSeries(id, range) {
  const h = S.history[id] || {};
  const now = Date.now();
  const all = historyFuels(id).map((code) => ({ code, pts: h[code].map(([t, p]) => [tsMs(t), p]).filter(([t]) => !isNaN(t)) }));
  const earliest = Math.min(...all.flatMap((s) => s.pts.map((p) => p[0])), now);
  const from = range === "all" ? Math.min(earliest, now - 864e5) : now - Number(range) * 864e5;
  return {
    from, now,
    series: all.map(({ code, pts }) => {
      const before = pts.filter(([t]) => t <= from);
      const inside = pts.filter(([t]) => t > from);
      const start = before.length ? [[from, before[before.length - 1][1]]] : [];
      const visible = [...start, ...inside];
      if (!visible.length) return null;
      return { code, changes: inside, line: [...visible, [now, visible[visible.length - 1][1]]] };
    }).filter(Boolean),
  };
}

function niceStep(span) {
  for (const s of [0.5, 1, 2, 5, 10, 20, 50]) if (span / s <= 5) return s;
  return 100;
}

function renderHistory() {
  const id = HS.id;
  $("hist-range").innerHTML = RANGES.map(([v, label]) =>
    `<button class="chip" data-range="${v}" aria-pressed="${HS.range === v}">${label}</button>`).join("");
  const { from, now, series } = buildSeries(id, HS.range);
  HS.series = series;
  const box = $("hist-chart");

  $("hist-legend").innerHTML = series.length >= 2
    ? series.map((s) => `<span class="lg"><i style="background:${fuelColor(s.code)}"></i>${esc(fuelName(s.code))}</span>`).join("")
    : "";

  if (!series.length) {
    box.innerHTML = `<div class="empty small">No price history recorded for this station yet.</div>`;
    $("hist-table").innerHTML = "";
    return;
  }

  // Geometry
  const W = Math.max(280, box.clientWidth || 320), H = 220;
  const m = { l: 42, r: 58, t: 12, b: 26 };
  const vals = series.flatMap((s) => s.line.map((p) => p[1]));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max(0.5, (hi - lo) * 0.12);
  lo -= pad; hi += pad;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = (t) => m.l + ((t - from) / Math.max(1, now - from)) * (W - m.l - m.r);
  const y = (p) => m.t + (1 - (p - lo) / (hi - lo)) * (H - m.t - m.b);
  HS.geom = { x, y, from, now, m, W, H };

  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Price history chart">`;
  for (let v = lo; v <= hi + 1e-9; v += step) {
    const yy = y(v).toFixed(1);
    svg += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${yy}" y2="${yy}"/>` +
      `<text class="axis" x="${m.l - 6}" y="${yy}" text-anchor="end" dominant-baseline="middle">${Number.isInteger(v) ? v : v.toFixed(1)}p</text>`;
  }
  const ticks = W < 480 ? 2 : 4; // fewer date labels on a phone so they never collide
  for (let i = 0; i <= ticks; i++) {
    const t = from + ((now - from) * i) / ticks;
    svg += `<text class="axis" x="${x(t).toFixed(1)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === ticks ? "end" : "middle"}">${fmtDay(t)}</text>`;
  }
  for (const s of series) {
    let d = `M${x(s.line[0][0]).toFixed(1)},${y(s.line[0][1]).toFixed(1)}`;
    for (let i = 1; i < s.line.length; i++) d += `H${x(s.line[i][0]).toFixed(1)}V${y(s.line[i][1]).toFixed(1)}`;
    svg += `<path class="hline" d="${d}" stroke="${fuelColor(s.code)}"/>`;
    for (const [t, p] of s.changes) svg += `<circle class="hdot" cx="${x(t).toFixed(1)}" cy="${y(p).toFixed(1)}" r="4" fill="${fuelColor(s.code)}"/>`;
  }
  // End labels (text in text colour; nudged apart with a leader line if they'd overlap)
  const ends = series.map((s) => ({ code: s.code, p: s.line[s.line.length - 1][1], y0: y(s.line[s.line.length - 1][1]) }))
    .sort((a, b) => a.y0 - b.y0);
  for (let i = 0; i < ends.length; i++) ends[i].yl = i && ends[i].y0 - ends[i - 1].yl < 14 ? ends[i - 1].yl + 14 : ends[i].y0;
  for (const e of ends) {
    if (Math.abs(e.yl - e.y0) > 1) svg += `<line class="leader" x1="${W - m.r}" y1="${e.y0.toFixed(1)}" x2="${W - m.r + 6}" y2="${e.yl.toFixed(1)}"/>`;
    svg += `<text class="endlbl" x="${W - m.r + 8}" y="${e.yl.toFixed(1)}" dominant-baseline="middle">${e.p.toFixed(1)}p</text>`;
  }
  svg += `<line id="hist-cross" class="cross" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" visibility="hidden"/>`;
  svg += `<rect class="hover-hit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}"/></svg>`;
  box.innerHTML = svg + `<div class="tip" id="hist-tip" hidden></div>`;

  // Table of changes (newest first) - also the accessible view of the chart.
  const rows = [];
  for (const s of series) {
    const all = (S.history[id][s.code] || []).map(([t, p]) => [tsMs(t), p]);
    s.changes.forEach(([t, p]) => {
      const i = all.findIndex((q) => q[0] === t && q[1] === p);
      rows.push({ t, code: s.code, p, d: i > 0 ? p - all[i - 1][1] : null });
    });
  }
  rows.sort((a, b) => b.t - a.t);
  $("hist-table").innerHTML = rows.length ? `<table><thead><tr><th>When</th><th>Fuel</th><th>Price</th><th>Change</th></tr></thead><tbody>` +
    rows.slice(0, 200).map((r) => `<tr><td>${esc(fmtWhen(r.t))}</td>
      <td><i class="key" style="background:${fuelColor(r.code)}"></i>${esc(shortFuel(r.code))}</td>
      <td>${r.p.toFixed(1)}p</td><td class="${r.d > 0 ? "up" : r.d < 0 ? "down" : ""}">${r.d == null ? "first" : (r.d > 0 ? "▲ +" : "▼ −") + Math.abs(r.d).toFixed(1) + "p"}</td></tr>`).join("") +
    `</tbody></table>` : `<p class="muted small">No changes in this period.</p>`;
}

function valueAt(line, t) {
  let v = null;
  for (const [tt, p] of line) { if (tt <= t) v = p; else break; }
  return v;
}

function onChartMove(e) {
  const g = HS.geom; if (!g) return;
  const svg = $("hist-chart").querySelector("svg"); if (!svg) return;
  const r = svg.getBoundingClientRect();
  const px = ((e.clientX - r.left) / r.width) * g.W;
  const t = g.from + ((px - g.m.l) / (g.W - g.m.l - g.m.r)) * (g.now - g.from);
  if (t < g.from || t > g.now) return onChartLeave();
  const cross = $("hist-cross");
  cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
  const tip = $("hist-tip");
  tip.innerHTML = `<b>${esc(fmtWhen(t))}</b>` + HS.series.map((s) => {
    const v = valueAt(s.line, t);
    return v == null ? "" : `<div><i class="key" style="background:${fuelColor(s.code)}"></i>${esc(shortFuel(s.code))} <b>${v.toFixed(1)}p</b></div>`;
  }).join("");
  tip.hidden = false;
  const left = ((px / g.W) * r.width);
  tip.style.left = `${Math.min(Math.max(left + 12, 0), r.width - tip.offsetWidth)}px`;
  if (left + 12 + tip.offsetWidth > r.width) tip.style.left = `${Math.max(0, left - tip.offsetWidth - 12)}px`;
}
function onChartLeave() {
  const c = $("hist-cross"); if (c) c.setAttribute("visibility", "hidden");
  const tip = $("hist-tip"); if (tip) tip.hidden = true;
}

// ---------------------------------------------------------------- CSV
function csvEscape(v) { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }

function historyCsv(ids) {
  const lines = [["date", "time_utc", "station", "brand", "address", "postcode", "fuel", "price_pence", "change_pence"].join(",")];
  for (const id of ids) {
    const s = S.byId.get(id) || { n: id, b: "", a: "", t: "", p: "" };
    for (const [code, pts] of Object.entries(S.history[id] || {})) {
      pts.forEach(([ts, p], i) => {
        lines.push([ts.slice(0, 10), ts.slice(11, 16), s.n, s.b, [s.a, s.t].filter(Boolean).join(", "), s.p,
          fuelName(code), p.toFixed(1), i ? (p - pts[i - 1][1]).toFixed(1) : ""].map(csvEscape).join(","));
      });
    }
  }
  return lines.join("\n") + "\n";
}

function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------------------------------------------------------------- My alerts card
function renderHistoryCard() {
  const ids = Object.keys(S.history || {}).filter(hasHistory);
  const first = Math.min(...ids.flatMap((id) => Object.values(S.history[id]).flatMap((pts) => pts.map((p) => tsMs(p[0])))));
  $("hist-summary").textContent = ids.length
    ? `${ids.length} stations recorded${isFinite(first) ? `, going back to ${new Date(first).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}` : ""}.`
    : "History appears after the next price check.";
  const r = String(S.wl.history_radius_miles ?? 15);
  if (![...$("hist-radius").options].some((o) => o.value === r)) $("hist-radius").add(new Option(`${r} mi`, r));
  $("hist-radius").value = r;
  $("hist-all").disabled = !ids.length;
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-hist]");
  if (b) { e.preventDefault(); openHistory(b.dataset.hist); }
});
$("hist-range").addEventListener("click", (e) => {
  const c = e.target.closest("[data-range]"); if (!c) return;
  HS.range = c.dataset.range; store.set("hist_range", HS.range); renderHistory();
});
$("hist-close").addEventListener("click", () => $("hist").close());
$("hist").addEventListener("click", (e) => { if (e.target === $("hist")) $("hist").close(); });
$("hist-chart").addEventListener("pointermove", onChartMove);
$("hist-chart").addEventListener("pointerdown", onChartMove);
$("hist-chart").addEventListener("pointerleave", onChartLeave);
$("hist-csv").addEventListener("click", () => {
  const s = S.byId.get(HS.id);
  download(`price-history-${norm(s ? s.n : HS.id).slice(0, 30) || "station"}.csv`, historyCsv([HS.id]));
});
$("hist-all").addEventListener("click", () =>
  download(`fuel-price-history-${new Date().toISOString().slice(0, 10)}.csv`, historyCsv(Object.keys(S.history || {}))));
$("hist-radius").addEventListener("change", (e) => { S.wl.history_radius_miles = Number(e.target.value); changed(); });
window.addEventListener("resize", () => { if ($("hist").open) renderHistory(); });
