// Static SVG interval charts: one row per configuration, the median of its trials as a dot, the confidence
// interval as a bar, every trial as a small open circle. No dependencies; tested in bench/test/svg.test.mjs.

const C = { surface: "#ffffff", text: "#191919", muted: "#666666", grid: "#e6e6e6", series: "#257de0" };
const FONT = "font-family=\"system-ui, -apple-system, 'Segoe UI', sans-serif\"";

export const escapeXml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Compact number for labels: 18,300 / 1,148 / 90.4 / 3.42. */
export function formatNumber(v) {
  if (v == null || !Number.isFinite(v)) return "–";
  const abs = Math.abs(v);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return v.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

const formatTick = (v) => (Math.abs(v) >= 1 ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(+v.toPrecision(2)));

/** Axis ticks: 1-2-5 steps for linear scales, 1-2-5 per decade for log scales. */
export function ticks(min, max, log) {
  if (log) {
    const out = [];
    for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) {
      for (const m of [1, 2, 5]) {
        const v = m * 10 ** e;
        if (v >= min && v <= max) out.push(v);
      }
    }
    return out;
  }
  const span = max - min || 1;
  const raw = span / 5;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}

/**
 * rows: [{ label, median, lo, hi, points: number[] }], sorted as they should appear.
 * options: title, subtitle, unit (axis label), log (log x-scale), note (footer line).
 */
export function intervalChart(rows, { title, subtitle = "", unit = "", log = false, note = "" }) {
  const W = 760, labelW = 210, valueW = 70, padR = 16, rowH = 24, top = subtitle ? 64 : 46, axisH = 34;
  const plotL = labelW, plotR = W - valueW - padR;
  const values = rows.flatMap((r) => [r.lo, r.hi, r.median, ...(r.points || [])]).filter((v) => Number.isFinite(v) && (!log || v > 0));
  let min = values.length ? Math.min(...values) : 0, max = values.length ? Math.max(...values) : 1;
  if (log) {
    min = 10 ** Math.floor(Math.log10(min || 1));
    max = 10 ** Math.ceil(Math.log10(max || 10));
  } else {
    min = Math.min(0, min);
    const t = ticks(min, max * 1.05, false);
    max = t.at(-1) >= max ? t.at(-1) : max * 1.05;
  }
  const x = (v) => (log ? plotL + ((Math.log10(v) - Math.log10(min)) / (Math.log10(max) - Math.log10(min))) * (plotR - plotL) : plotL + ((v - min) / (max - min)) * (plotR - plotL));
  const plotH = rows.length * rowH;
  const H = top + plotH + axisH + (note ? 22 : 6);
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">`);
  out.push(`<title id="t">${escapeXml(title)}</title><desc id="d">${escapeXml([subtitle, note].filter(Boolean).join(" "))}</desc>`);
  out.push(`<rect width="${W}" height="${H}" fill="${C.surface}"/>`);
  out.push(`<text x="16" y="26" ${FONT} font-size="16" font-weight="600" fill="${C.text}">${escapeXml(title)}</text>`);
  if (subtitle) out.push(`<text x="16" y="46" ${FONT} font-size="12" fill="${C.muted}">${escapeXml(subtitle)}</text>`);
  for (const v of ticks(min, max, log)) {
    const tx = x(v).toFixed(1);
    out.push(`<line x1="${tx}" x2="${tx}" y1="${top - 4}" y2="${top + plotH}" stroke="${C.grid}" stroke-width="1"/>`);
    out.push(`<text x="${tx}" y="${top + plotH + 16}" ${FONT} font-size="11" fill="${C.muted}" text-anchor="middle">${escapeXml(formatTick(v))}</text>`);
  }
  out.push(`<text x="${((plotL + plotR) / 2).toFixed(1)}" y="${top + plotH + 31}" ${FONT} font-size="11" fill="${C.muted}" text-anchor="middle">${escapeXml(unit)}${log ? " (log scale)" : ""}</text>`);
  rows.forEach((r, i) => {
    const cy = top + i * rowH + rowH / 2;
    const tip = `${r.label}: median ${formatNumber(r.median)}${Number.isFinite(r.lo) ? `, interval ${formatNumber(r.lo)}-${formatNumber(r.hi)}` : ""}, n=${(r.points || []).length}`;
    out.push(`<g><title>${escapeXml(tip)}</title>`);
    out.push(`<text x="${labelW - 10}" y="${cy + 4}" ${FONT} font-size="12" fill="${C.text}" text-anchor="end">${escapeXml(r.label)}</text>`);
    if (Number.isFinite(r.lo) && Number.isFinite(r.hi) && (!log || r.lo > 0)) {
      out.push(`<line x1="${x(r.lo).toFixed(1)}" x2="${x(r.hi).toFixed(1)}" y1="${cy}" y2="${cy}" stroke="${C.series}" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`);
    }
    for (const p of r.points || []) {
      if (Number.isFinite(p) && (!log || p > 0)) out.push(`<circle cx="${x(p).toFixed(1)}" cy="${cy}" r="2.5" fill="none" stroke="${C.series}" stroke-width="1" opacity="0.7"/>`);
    }
    if (Number.isFinite(r.median) && (!log || r.median > 0)) {
      out.push(`<circle cx="${x(r.median).toFixed(1)}" cy="${cy}" r="4.5" fill="${C.series}" stroke="${C.surface}" stroke-width="2"/>`);
    }
    out.push(`<text x="${W - padR}" y="${cy + 4}" ${FONT} font-size="12" fill="${C.text}" text-anchor="end">${escapeXml(formatNumber(r.median))}</text>`);
    out.push(`</g>`);
  });
  if (note) out.push(`<text x="16" y="${H - 8}" ${FONT} font-size="11" fill="${C.muted}">${escapeXml(note)}</text>`);
  out.push(`</svg>`);
  return out.join("\n") + "\n";
}
