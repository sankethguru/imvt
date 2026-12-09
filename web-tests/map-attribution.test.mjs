import test from "node:test";
import assert from "node:assert/strict";
import { createBaseLayers, ESRI_URL, OSM_TILE_URL } from "../imvt/web/js/map-editor.js";

// Minimal Leaflet stand-in: records the URL and options of each tile layer.
const L = { tileLayer: (url, options) => ({ url, options }) };

test("defaults: OSM tiles, Esri imagery, required credits", () => {
  const b = createBaseLayers(L, {});
  assert.equal(b.OpenStreetMap.url, OSM_TILE_URL);
  assert.match(b.OpenStreetMap.options.attribution, /© <a href="https:\/\/www\.openstreetmap\.org\/copyright"[^>]*>OpenStreetMap<\/a> contributors/);
  assert.match(b.OpenStreetMap.options.attribution, /Report a map problem/);
  assert.match(b.OpenStreetMap.options.attribution, /openstreetmap\.org\/fixthemap/);
  assert.equal(b.Satellite.url, ESRI_URL);
  assert.match(b.Satellite.options.attribution, /^Powered by <a href="https:\/\/www\.esri\.com"[^>]*>Esri<\/a> \| Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community$/);
});

test("config overrides tile and imagery sources and credits", () => {
  const config = { tile_url: "https://tiles.example.org/{z}/{x}/{y}.png", tile_attribution: "By Example",
    imagery_url: "https://img.example.org/{z}/{y}/{x}", imagery_attribution: "Imagery by Example" };
  const b = createBaseLayers(L, { config });
  assert.equal(b.OpenStreetMap.url, config.tile_url);
  assert.equal(b.OpenStreetMap.options.attribution, "By Example");
  assert.equal(b.Satellite.url, config.imagery_url);
  assert.equal(b.Satellite.options.attribution, "Imagery by Example");
});

test("imagery off hides the satellite layer; the health URL wins over config", () => {
  assert.equal(createBaseLayers(L, { config: { imagery: "off" } }).Satellite, undefined);
  assert.equal(createBaseLayers(L, { imageryUrl: "off" }).Satellite, undefined);
  assert.equal(createBaseLayers(L, { imageryUrl: "https://a.example.org/{z}/{x}/{y}", config: { imagery_url: "https://b.example.org" } }).Satellite.url, "https://a.example.org/{z}/{x}/{y}");
});
