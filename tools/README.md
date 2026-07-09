# Track Generation

This directory contains the repeatable track-data pipeline used by the app.

## Database

Start PostGIS with:

```bash
docker compose -f tools/docker-compose.yml up -d
```

Import the Network Rail GeoPackage with:

```bash
./tools/import_gpkg.sh
```

Override the defaults with:

```bash
GPKG_PATH="/path/to/NWR_GTCL.gpkg" PG_DSN="PG:host=localhost port=5432 dbname=city_tiles user=city_tiles password=city_tiles" ./tools/import_gpkg.sh
```

Apply app tables with:

```bash
npm run db:migrate
```

## Generate `public/tracks.geojson`

```bash
npm run tracks:export
```

Defaults:

- Source table: `nwr_gtcl`
- Source SRID: `27700`
- Output: `public/tracks.geojson`
- Bbox: `-3.18,52.85,-1.62,54.02`

Override with environment variables:

```bash
TRACKS_BBOX="-2.35,53.42,-2.10,53.55" TRACKS_OUTPUT="public/tracks.geojson" npm run tracks:export
```

## Offline Draping Prototype

Run the dev server and open the draping tool:

```bash
npm run drape:dev
```

Then visit:

```text
http://127.0.0.1:5173/tools/offline-drape.html
```

The tool processes a Manchester Piccadilly radius, downloads a hybrid GeoJSON with `[lon, lat, drapedHeight]`, and persists unique draped points to `track_drape_runs` / `track_drape_points`.

## Export Draped Tracks For Rendering

After a drape run has been saved to Postgres, generate the static render file with:

```bash
npm run tracks:export:draped
```

Defaults:

- Input: `public/tracks.geojson`
- Output: `public/tracks-draped.geojson`
- Run: latest `track_drape_runs` row
- Densify spacing: `10m`

Override with environment variables:

```bash
DRAPE_RUN_ID=1 TRACKS_DRAPED_OUTPUT="public/tracks-draped.geojson" npm run tracks:export:draped
```

The main renderer prefers `tracks-draped.geojson` when present and falls back to `tracks.geojson` when it is missing.

## Edit Draped Points

Run the dev server and open:

```text
http://127.0.0.1:5173/tools/drape-editor.html
```

The editor loads the latest drape run, displays colored drape points, and lets you edit/revert individual point heights. Manual edits are stored in `edited_height_m` so the raw `draped_height_m` remains auditable.

After editing, rerun:

```bash
npm run tracks:export:draped
```

## Offline Draping — 2 Pass (Cached Geometry)

The single-pass prototype drapes against whatever coarse LOD the fixed overhead
camera pulls in, which is less accurate than the runtime drape (the runtime
re-raycasts as the user's camera streams finer tiles). The 2-pass variant
closes that gap offline and avoids re-hitting Google on every re-run.

Run the dev server and open:

```text
http://127.0.0.1:5173/tools/offline-drape-2pass.html
```

### Pass 1 — Capture geometry

`Capture high-detail geometry` walks a `LoadRegionPlugin` `SphereRegion`
(`errorTarget = 1`, matching `useRecommendedSettings`) chunk-by-chunk along the
Manchester Piccadilly track, forcing Google to stream the highest-LOD tiles
along the path independent of the camera. Each chunk's loaded mesh geometry is
exported to a GLB and persisted under `tools/drape-cache/<runId>/chunks/`,
plus a `manifest.json` recording the reorientation matrix and the unique
drape points. Requires `VITE_GOOGLE_API_KEY`.

### Pass 2 — Drape from cache

`Drape from cached geometry` reloads every chunk GLB into a plain Three.js
scene (no network, no auth) and raycasts each manifest point against the
cached mesh. The hit heights are saved to `track_drape_runs` /
`track_drape_points` like the single-pass tool, so the same downstream
pipeline applies:

```bash
npm run tracks:export:draped
```

Re-running the drape pass does not contact Google; only Pass 1 does. Confirm
your Google Maps Platform terms before persisting derived mesh geometry.

## Chunk Viewer

Inspect the captured geometry without running the drape. Run the dev server and open:

```text
http://127.0.0.1:5173/tools/chunk-viewer.html
```

The viewer lists every run in `tools/drape-cache/`, loads all chunk GLBs for the
selected run into a plain Three.js scene (no Google auth, no network beyond the
local cache API), frames the camera to the geometry bounds, and optionally
overlays the manifest's track points. Use it to verify a capture before spending
a drape pass on it.
