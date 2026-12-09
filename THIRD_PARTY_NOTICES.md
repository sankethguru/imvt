# Third-party notices

IMVT itself is released under the [MIT licence](LICENSE). It uses the following third-party software, data and
services. This file lists them for convenience; the licence texts of the upstream projects apply.

## Bundled in this repository

### Leaflet

- Vendored in `imvt/web/vendor/leaflet/` (version 1.9.4), with its licence in `imvt/web/vendor/leaflet/LICENSE`.
- Licence: BSD-2-Clause. Copyright (c) 2010-2023 Volodymyr Agafonkin; copyright (c) 2010-2011 CloudMade.
- <https://leafletjs.com>

### Fonts and icons

No fonts are vendored or loaded from a font service (the UI uses the system font stack). The icons and logo in
`imvt/web/img/` are part of IMVT and covered by its MIT licence. Leaflet's own control images in
`imvt/web/vendor/leaflet/images/` are covered by Leaflet's licence above.

## Map data and services (used at run time, not bundled)

### OpenStreetMap data and tiles

- Junction geometry and the default street map come from OpenStreetMap.
- Data licence: Open Database Licence (ODbL) 1.0. Attribution: "© OpenStreetMap contributors"
  (<https://www.openstreetmap.org/copyright>). The web UI shows this attribution on the map.
- The default tile server (`tile.openstreetmap.org`) is run by the OpenStreetMap Foundation and is subject to the
  [Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/): it is meant for light use, needs
  visible attribution and a valid referrer, and gives no uptime guarantee. For a busy public deployment, point
  `IMVT_TILE_URL` at a commercial or self-hosted tile provider and set `IMVT_TILE_ATTRIBUTION` to that provider's
  required credit.

### Esri World Imagery

- The optional satellite layer uses Esri World Imagery tiles (`server.arcgisonline.com`).
- Governed by Esri's terms of use. Attribution is required and is shown on the map: "Powered by Esri | Source: Esri,
  Maxar, Earthstar Geographics, and the GIS User Community".
- Free for non-revenue use. For heavier use, register a free ArcGIS account and obtain a developer key, and follow
  Esri's terms for your usage. Set `IMVT_IMAGERY=off` to hide the layer, or `IMVT_IMAGERY_URL` and
  `IMVT_IMAGERY_ATTRIBUTION` to use another provider.
- <https://www.esri.com>

### Overpass API

- Road data is fetched from public Overpass API instances (by default `overpass-api.de` and `overpass.kumi.systems`),
  which return OpenStreetMap data under the ODbL.
- Public instances are shared and subject to fair use; IMVT caches responses on disk to keep its load low. Use
  `IMVT_OVERPASS_URL` to point at your own instance.

## Installed with the Docker image (not bundled in the repository)

### Eclipse SUMO

- The microsimulation engine. The default Docker image installs the `sumo` and `sumo-tools` Debian packages; SUMO is
  not part of this repository, and is absent from the slim image and from Vercel.
- Licence: Eclipse Public License 2.0 (EPL-2.0) (some components carry additional licences, see the
  SUMO distribution). <https://eclipse.dev/sumo/>

## Python dependencies

Direct dependencies from `pyproject.toml`, and what they pull in. Licences are taken from each package's metadata
(installed versions shown); packages marked with an asterisk are optional extras of `uvicorn[standard]` that were not
installed in the environment this list was checked in, so their licence is from the upstream project.

| Package | Licence |
|---|---|
| fastapi (0.165.1) | MIT |
| uvicorn (0.54.0) | BSD-3-Clause |
| pydantic (2.13.5), pydantic-core | MIT |
| httpx (0.29.0) | BSD-3-Clause |
| starlette (1.7.0) | BSD-3-Clause |
| annotated-types, annotated-doc, typing-inspection | MIT |
| typing-extensions | PSF-2.0 |
| anyio, h11 | MIT |
| httpcore, idna, click | BSD-3-Clause |
| sniffio | MIT OR Apache-2.0 |
| certifi | MPL-2.0 |
| python-dotenv | BSD-3-Clause |
| PyYAML | MIT |
| httptools\* | MIT |
| uvloop\* | MIT OR Apache-2.0 |
| watchfiles\* | MIT |
| websockets\* | BSD-3-Clause |

Development-only (`dev` extra, not shipped): pytest (MIT), ruff (MIT), python-multipart (Apache-2.0).

## Optional: Vercel Web Analytics

On the Vercel-hosted public demo only, the page loads Vercel's Web Analytics script from the same origin
(`/_vercel/insights/script.js`) for cookieless page-view counts. It is not loaded anywhere else.
