import test from "node:test";
import assert from "node:assert/strict";
import { toLatLon, toXY, bearingOf, bearingOfXY, destinationPoint, distanceFrom, snapAngle, metresPerDegree, effectiveSnap, angleDiff, fmtBearing } from "../imvt/web/js/geo.js";

const origins = [{ lat: 12.9716, lon: 77.5946 }, { lat: 0, lon: 0 }, { lat: 51.5, lon: -0.12 }, { lat: -33.9, lon: 151.2 }];

test("round trip xy -> latlon -> xy is accurate (< 0.05 m) within 500 m", () => {
  for (const o of origins) {
    for (let x = -500; x <= 500; x += 125) {
      for (let y = -500; y <= 500; y += 125) {
        const ll = toLatLon(o, x, y);
        const [x2, y2] = toXY(o, ll.lat, ll.lon);
        assert.ok(Math.hypot(x - x2, y - y2) < 0.05, `${o.lat} ${x},${y}`);
      }
    }
  }
});

test("scale is sensible: 100 m north ~ 0.0009 deg lat; east scales with cos(lat)", () => {
  const o = { lat: 60, lon: 10 };
  const m = metresPerDegree(60);
  assert.ok(Math.abs(m.lat - 111412) < 100);
  assert.ok(Math.abs(m.lon - 55800) < 100);
  const ll = toLatLon(o, 0, 100);
  assert.ok(Math.abs(ll.lat - o.lat - 100 / m.lat) < 1e-12);
});

test("bearings follow compass convention", () => {
  const o = { lat: 12.97, lon: 77.59 };
  const at = (x, y) => { const p = toLatLon(o, x, y); return bearingOf(o, p.lat, p.lon); };
  assert.ok(Math.abs(at(0, 100) - 0) < 1e-6 || Math.abs(at(0, 100) - 360) < 1e-6);
  assert.ok(Math.abs(at(100, 0) - 90) < 1e-6);
  assert.ok(Math.abs(at(0, -100) - 180) < 1e-6);
  assert.ok(Math.abs(at(-100, 0) - 270) < 1e-6);
  assert.ok(Math.abs(at(100, 100) - 45) < 1e-6);
  assert.ok(Math.abs(bearingOfXY(-1, 1) - 315) < 1e-9);
});

test("destinationPoint, distanceFrom and snapAngle", () => {
  const o = { lat: 12.97, lon: 77.59 };
  const p = destinationPoint(o, 30, 120);
  assert.ok(Math.abs(distanceFrom(o, p.lat, p.lon) - 120) < 0.05);
  assert.ok(Math.abs(bearingOf(o, p.lat, p.lon) - 30) < 1e-6);
  assert.equal(snapAngle(32.4), 30);
  assert.equal(snapAngle(33), 35);
  assert.equal(snapAngle(358), 0);
  assert.equal(snapAngle(-2), 0);
});

test("snap modes: Off passes the angle through, 1 and 5 degrees snap, Shift toggles", () => {
  assert.equal(snapAngle(47.35, 0), 47.35);
  assert.equal(snapAngle(-0.3, 0), 359.7);
  assert.equal(snapAngle(47.35, null), 47.35);
  assert.equal(snapAngle(47.35, 1), 47);
  assert.equal(snapAngle(47.6, 1), 48);
  assert.equal(snapAngle(47.35, 5), 45);
  assert.equal(effectiveSnap(0, false), 0);
  assert.equal(effectiveSnap(0, true), 5, "Shift turns snapping on when Off");
  assert.equal(effectiveSnap(1, false), 1);
  assert.equal(effectiveSnap(1, true), 0, "Shift frees a snapped drag");
  assert.equal(effectiveSnap(5, true), 0);
});

test("angleDiff and fmtBearing", () => {
  assert.equal(angleDiff(350, 10), 20);
  assert.equal(angleDiff(10, 350), -20);
  assert.equal(angleDiff(0, 180), 180);
  assert.equal(angleDiff(90, 90), 0);
  assert.equal(fmtBearing(47.3), "47.3");
  assert.equal(fmtBearing(47.349999), "47.35");
  assert.equal(fmtBearing(90), "90");
});
