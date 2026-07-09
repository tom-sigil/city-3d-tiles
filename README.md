# City 3D Tiles

TypeScript + Vite + Three.js project that streams Google Photorealistic 3D Tiles via the [3d-tiles-renderer](https://github.com/NASA-AMMOS/3D-Tiles-Renderer-js) library.

## Prerequisites

1. A Google Cloud project with the **Map Tiles API** enabled.
2. An API key created under *APIs & Services → Credentials*. Restrict the key to the Map Tiles API and to your domain.
3. Optionally a [session token](https://developers.google.com/maps/documentation/tile/session-tokens) for 3D-tile streaming (the auth plugin reuses the key).

## Setup

```bash
cd city-3d-tiles
npm install
cp .env.example .env
# edit .env and paste your key after VITE_GOOGLE_API_KEY=
npm run tile-proxy:start
npm run dev
```

Open the printed `http://localhost:5173` URL. Drag to orbit, scroll to zoom, right-drag to pan.

The viewer now requests Google 3D Tiles through the local `tile-proxy` service at `http://127.0.0.1:8090`, which forwards cache misses to Google using a server-side API key.

If the proxy port is already occupied, `tile-proxy:start` now exits with a clear error. You can confirm the live proxy session state with `npm run tile-proxy:status`.

## PostGIS in Docker (for loading the GeoPackage)

Bring up Postgres + PostGIS:

```bash
docker compose up -d postgres
```

This project includes `docker-compose.yml` with:

- PostGIS database on `localhost:5432`
- DB/user/password all set to `city_tiles`
- Your `NWR_GTCL20260608` folder mounted read-only at `/import` inside the container

To load the GeoPackage into PostGIS:

```bash
docker run --rm \
  --network host \
  -v /Users/tom.edge/Downloads/NWR_GTCL20260608:/import:ro \
  ghcr.io/osgeo/gdal:alpine-small-latest \
  ogr2ogr -f PostgreSQL \
  "PG:host=127.0.0.1 port=5432 dbname=city_tiles user=city_tiles password=city_tiles" \
  /import/NWR_GTCL20260608.gpkg \
  -nln nwr_gtcl \
  -nlt PROMOTE_TO_MULTI \
  -lco GEOMETRY_NAME=geom \
  -overwrite
```

## How it works

- `src/main.ts` builds a Three.js scene with hemisphere + directional lighting and `OrbitControls`.
- `TilesRenderer` (from `3d-tiles-renderer`) manages the OGC 3D Tiles traversal: it fetches `root.json`, then recursively loads child tiles that intersect the camera frustum within the configured error budget.
- `GoogleCloudAuthPlugin` injects your API key into tile requests and rotates session tokens.
- Each tile's content (`.b3dm` → embedded glTF) is decoded into a `THREE.Group` and added under `tilesRenderer.group`. The library applies the tile's RTC center + region transforms for you, so the scene ends up in ECEF-ish meters around `(0,0,0)`.

## Notes

- The default camera target is set to roughly London-ish tile coordinates — you'll likely want to fly to a specific city. Replace the `controls.target` and `camera.position` values with your own, or add a "flyTo" using the camera's matrix. The 3d-tiles-renderer docs show how to compute an ECEF→local frame from lat/long with `three`'s `Matrix4` if you want geographic placement.
- The tileset is in WGS84/ECEF. To place a real-world city at the origin and point "up" correctly, use `tilesRenderer.group`'s matrix to rotate ECEF to a local-east-north-up frame. See the library's `GLTFCesiumExtension`/`TilesRenderer` examples for a `latLonToECEF` helper.
- Google's Terms of Service permit *rendering* streamed tiles; caching geometry or redistributing it is restricted. Keep the on-screen attribution.
- No data leaves your machine except tile fetches to `tile.googleapis.com`.
