// Pure geo helpers (no DOM): local equirectangular projection around a junction origin.
// x = metres east, y = metres north. Accurate to well under 0.05 m within ~500 m.

const DEG = Math.PI / 180;

/** Metres per degree of latitude / longitude at latitude `lat` (WGS84 series). */
export function metresPerDegree(lat) {
  const p = lat * DEG;
  return {
    lat: 111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p) - 0.0023 * Math.cos(6 * p),
    lon: 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p),
  };
}

/** Local metres (x east, y north) -> { lat, lon }. */
export function toLatLon(origin, x, y) {
  const m = metresPerDegree(origin.lat);
  return { lat: origin.lat + y / m.lat, lon: origin.lon + x / m.lon };
}

/** { lat, lon } -> local metres [x, y]. */
export function toXY(origin, lat, lon) {
  const m = metresPerDegree(origin.lat);
  return [(lon - origin.lon) * m.lon, (lat - origin.lat) * m.lat];
}

/** Compass bearing (deg clockwise from north, [0,360)) of a lat/lon seen from the origin. */
export function bearingOf(origin, lat, lon) {
  const [x, y] = toXY(origin, lat, lon);
  return bearingOfXY(x, y);
}

export function bearingOfXY(x, y) {
  return (((Math.atan2(x, y) / DEG) % 360) + 360) % 360;
}

/** Distance in metres from the origin to a lat/lon. */
export function distanceFrom(origin, lat, lon) {
  const [x, y] = toXY(origin, lat, lon);
  return Math.hypot(x, y);
}

/** Point `dist` metres from the origin along compass `bearing`. */
export function destinationPoint(origin, bearingDeg, dist) {
  const b = bearingDeg * DEG;
  return toLatLon(origin, Math.sin(b) * dist, Math.cos(b) * dist);
}

/** Snap an angle (deg) to the nearest multiple of `step`, result in [0,360). A step of 0 (or null) means "no snapping": the angle is only normalised. */
export function snapAngle(deg, step = 5) {
  if (step === 0 || step === null || !(step > 0)) return deg >= 0 && deg < 360 ? deg : ((deg % 360) + 360) % 360;
  const s = Math.round(deg / step) * step;
  return ((s % 360) + 360) % 360;
}

/** The snap step in effect: `mode` is the chosen step (0 = Off, 1 or 5 degrees); holding Shift toggles it (Off -> 5 degrees, a step -> Off). */
export function effectiveSnap(mode, shift = false) {
  const m = mode > 0 ? mode : 0;
  return shift ? (m > 0 ? 0 : 5) : m;
}

/** Signed smallest difference b - a in degrees, in (-180, 180]. */
export function angleDiff(a, b) {
  const d = ((((b - a) % 360) + 540) % 360) - 180;
  return d === -180 ? 180 : d;
}

/** Display text for a bearing: up to 2 decimals, no trailing zeros ("47.3", "47.35", "90"). */
export function fmtBearing(deg) {
  return String(+(+deg).toFixed(2));
}
