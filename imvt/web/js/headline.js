// Pure helpers for the live "Design B vs A" headline and metric formatting. No DOM: importable from Node.

export const MIN_SIM_S = 60;
const MINUS = "−"; // typographic minus

/** Signed whole-percent change from a to b, or null when the baseline is too small for a meaningful ratio. */
export function pctChange(a, b, minBase = 1) {
  if (!(a >= minBase) || !Number.isFinite(b)) return null;
  return Math.round(((b - a) / a) * 100);
}
const signed = (p) => (p === 0 ? "0%" : `${p < 0 ? MINUS : "+"}${Math.abs(p)}%`);

/**
 * Headline comparing Design B with Design A from live sim stats (sim-layer stats(): simTime, avgQueue, avg_delay_s).
 * Returns { ready, kind: "better"|"worse"|"mixed"|"same"|"waiting"|"identical", text, queuePct, delayPct, progress }.
 */
export function designHeadline(a, b, { identical = false, minTime = MIN_SIM_S } = {}) {
  if (identical) {
    return { ready: false, kind: "identical", text: "Design B is the same as Design A. Edit either one on the map to compare.", queuePct: null, delayPct: null, progress: 1 };
  }
  const t = Math.min(a ? a.simTime : 0, b ? b.simTime : 0);
  if (!a || !b || t < minTime) {
    return { ready: false, kind: "waiting", text: `Comparing Design B with Design A: ${Math.floor(t)} of ${minTime} s simulated`, queuePct: null, delayPct: null, progress: Math.min(1, t / minTime) };
  }
  const queuePct = pctChange(a.avgQueue, b.avgQueue);
  const delayPct = pctChange(a.avg_delay_s, b.avg_delay_s, 2);
  const parts = [];
  if (queuePct != null) parts.push(`queues ${signed(queuePct)}`);
  if (delayPct != null) parts.push(`delay ${signed(delayPct)}`);
  if (!parts.length) {
    return { ready: true, kind: "same", text: "Both designs flow freely: no queues or delay to compare at this demand.", queuePct, delayPct, progress: 1 };
  }
  const vals = [queuePct, delayPct].filter((x) => x != null);
  const small = (x) => Math.abs(x) < 3;
  let kind = "mixed";
  if (vals.every(small)) kind = "same";
  else if (vals.every((x) => x <= 0 || small(x))) kind = "better";
  else if (vals.every((x) => x >= 0 || small(x))) kind = "worse";
  return { ready: true, kind, text: `Design B: ${parts.join(", ")}`, queuePct, delayPct, progress: 1 };
}

/** "m:ss" clock. */
export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
