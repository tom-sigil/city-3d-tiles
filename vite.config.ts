import { defineConfig } from 'vite';
import pg from 'pg';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://city_tiles:city_tiles@localhost:5432/city_tiles';
const DRAPE_CACHE_DIR = path.resolve(process.cwd(), 'tools/drape-cache');
const TILE_PROXY_ORIGIN = process.env.TILE_PROXY_ORIGIN ?? 'http://127.0.0.1:8090';

export default defineConfig({
  plugins: [drapeApiPlugin(), drapeCachePlugin()],
  server: {
    port: 5173,
    open: true,
    proxy: {
      '/api/google-tiles': {
        target: TILE_PROXY_ORIGIN,
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      input: {
        main: 'index.html',
        offlineDrape: 'tools/offline-drape.html',
        offlineDrape2pass: 'tools/offline-drape-2pass.html',
        drapeEditor: 'tools/drape-editor.html',
        chunkViewer: 'tools/chunk-viewer.html',
      },
    },
  },
});

function drapeApiPlugin() {
  return {
    name: 'drape-api',
    configureServer(server) {
      const pool = new Pool({ connectionString: DATABASE_URL });

      server.httpServer?.once('close', () => {
        void pool.end();
      });

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');

        try {
          if (req.method === 'GET' && url.pathname === '/api/drape-runs/latest') {
            const latest = await getLatestDrapeRun(pool);
            sendJson(res, latest);
            return;
          }

          const pointsMatch = url.pathname.match(/^\/api\/drape-runs\/(\d+)\/points$/);
          if (req.method === 'GET' && pointsMatch) {
            const bbox = parseBbox(url.searchParams.get('bbox'));
            const points = await getDrapeRunPoints(pool, Number(pointsMatch[1]), bbox);
            sendJson(res, points);
            return;
          }

          const pointMatch = url.pathname.match(/^\/api\/drape-points\/(\d+)$/);
          if (req.method === 'PATCH' && pointMatch) {
            const body = await readJson(req) as DrapePointPatchPayload;
            const point = await updateDrapePoint(pool, Number(pointMatch[1]), body);
            sendJson(res, point);
            return;
          }
        } catch (e) {
          console.error('[drape-api] request failed', e);
          sendJson(res, { error: e instanceof Error ? e.message : String(e) }, 500);
          return;
        }

        next();
      });

      server.middlewares.use('/api/drape-runs', async (req, res, next) => {
        if (req.method !== 'POST') return next();

        try {
          const body = await readJson(req);
          const saved = await saveDrapeRun(pool, body);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(saved));
        } catch (e) {
          console.error('[drape-api] failed to save drape run', e);
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      });
    },
  };
}

async function readJson(req: import('node:http').IncomingMessage): Promise<DrapeRunPayload> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as DrapeRunPayload;
}

function sendJson(res: import('node:http').ServerResponse, value: unknown, statusCode = 200): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

async function getLatestDrapeRun(pool: pg.Pool): Promise<DrapeRunSummary | null> {
  const result = await pool.query<DrapeRunSummary>(
    `
      select
        id,
        name,
        source,
        center_lat as "centerLat",
        center_lon as "centerLon",
        radius_m as "radiusMetres",
        densify_spacing_m as "densifySpacingMetres",
        metadata,
        created_at as "createdAt"
      from track_drape_runs
      order by created_at desc, id desc
      limit 1
    `,
  );
  return result.rows[0] ?? null;
}

async function getDrapeRunPoints(
  pool: pg.Pool,
  runId: number,
  bbox: Bbox | null,
): Promise<{ runId: number; points: DrapePointResponse[] }> {
  const params: unknown[] = [runId];
  let bboxSql = '';

  if (bbox) {
    params.push(bbox.minLon, bbox.minLat, bbox.maxLon, bbox.maxLat);
    bboxSql = 'and lon between $2 and $4 and lat between $3 and $5';
  }

  const result = await pool.query<DrapePointResponse>(
    `
      select
        id,
        lon,
        lat,
        draped_height_m as "drapedHeight",
        edited_height_m as "editedHeight",
        coalesce(edited_height_m, draped_height_m) as "effectiveHeight",
        hit,
        edit_status as status,
        note
      from track_drape_points
      where run_id = $1
      ${bboxSql}
      order by id
    `,
    params,
  );

  return { runId, points: result.rows };
}

async function updateDrapePoint(
  pool: pg.Pool,
  pointId: number,
  payload: DrapePointPatchPayload,
): Promise<DrapePointResponse> {
  const status = payload.status ?? (payload.editedHeight == null ? 'auto' : 'edited');
  if (!['auto', 'edited', 'rejected', 'needs_review'].includes(status)) throw new Error('Invalid status');
  if (payload.editedHeight != null && !Number.isFinite(payload.editedHeight)) throw new Error('Invalid editedHeight');

  const result = await pool.query<DrapePointResponse>(
    `
      update track_drape_points
      set
        edited_height_m = $2,
        edit_status = $3,
        note = $4,
        updated_at = now(),
        geom = case
          when coalesce($2::double precision, draped_height_m) is null then null
          else st_setsrid(st_makepoint(lon, lat, coalesce($2::double precision, draped_height_m)), 4326)
        end
      where id = $1
      returning
        id,
        lon,
        lat,
        draped_height_m as "drapedHeight",
        edited_height_m as "editedHeight",
        coalesce(edited_height_m, draped_height_m) as "effectiveHeight",
        hit,
        edit_status as status,
        note
    `,
    [pointId, payload.editedHeight, status, payload.note ?? null],
  );

  const point = result.rows[0];
  if (!point) throw new Error(`Drape point ${pointId} not found`);
  return point;
}

function parseBbox(value: string | null): Bbox | null {
  if (!value) return null;
  const parts = value.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) throw new Error('Invalid bbox');
  const [minLon, minLat, maxLon, maxLat] = parts;
  return { minLon, minLat, maxLon, maxLat };
}

async function saveDrapeRun(pool: pg.Pool, payload: DrapeRunPayload): Promise<{ runId: number; points: number }> {
  validateDrapeRunPayload(payload);
  const client = await pool.connect();

  try {
    await client.query('begin');
    const runResult = await client.query<{ id: number }>(
      `
        insert into track_drape_runs (
          name,
          source,
          center_lat,
          center_lon,
          radius_m,
          densify_spacing_m,
          metadata
        ) values ($1, $2, $3, $4, $5, $6, $7)
        returning id
      `,
      [
        payload.name,
        payload.source,
        payload.center.lat,
        payload.center.lon,
        payload.radiusMetres,
        payload.densifySpacingMetres,
        JSON.stringify(payload.metadata ?? {}),
      ],
    );
    const runId = runResult.rows[0].id;

    for (const point of payload.points) {
      await client.query(
        `
          insert into track_drape_points (
            run_id,
            lon,
            lat,
            draped_height_m,
            hit,
            geom
          ) values (
            $1,
            $2,
            $3,
            $4,
            $5,
            case
              when $4::double precision is null then null
              else st_setsrid(st_makepoint($2, $3, $4), 4326)
            end
          )
        `,
        [runId, point.lon, point.lat, point.drapedHeight, point.hit],
      );
    }

    await client.query('commit');
    return { runId, points: payload.points.length };
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
}

function validateDrapeRunPayload(payload: DrapeRunPayload): void {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid payload');
  if (typeof payload.name !== 'string' || payload.name.length === 0) throw new Error('Missing name');
  if (typeof payload.source !== 'string' || payload.source.length === 0) throw new Error('Missing source');
  if (!Number.isFinite(payload.center?.lat) || !Number.isFinite(payload.center?.lon)) throw new Error('Invalid center');
  if (!Number.isFinite(payload.radiusMetres)) throw new Error('Invalid radiusMetres');
  if (!Number.isFinite(payload.densifySpacingMetres)) throw new Error('Invalid densifySpacingMetres');
  if (!Array.isArray(payload.points)) throw new Error('Invalid points');

  for (const point of payload.points) {
    if (!Number.isFinite(point.lon) || !Number.isFinite(point.lat)) throw new Error('Invalid point coordinate');
    if (point.drapedHeight != null && !Number.isFinite(point.drapedHeight)) throw new Error('Invalid drapedHeight');
    if (typeof point.hit !== 'boolean') throw new Error('Invalid hit flag');
  }
}

interface DrapeRunPayload {
  name: string;
  source: string;
  center: { lat: number; lon: number };
  radiusMetres: number;
  densifySpacingMetres: number;
  metadata?: Record<string, unknown>;
  points: Array<{
    lon: number;
    lat: number;
    drapedHeight: number | null;
    hit: boolean;
  }>;
}

interface DrapePointPatchPayload {
  editedHeight: number | null;
  status?: string;
  note?: string | null;
}

interface DrapeRunSummary {
  id: number;
  name: string;
  source: string;
  centerLat: number;
  centerLon: number;
  radiusMetres: number;
  densifySpacingMetres: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

interface DrapePointResponse {
  id: number;
  lon: number;
  lat: number;
  drapedHeight: number | null;
  editedHeight: number | null;
  effectiveHeight: number | null;
  hit: boolean;
  status: string;
  note: string | null;
}

interface Bbox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

// ---------------------------------------------------------------------------
// Drape geometry cache plugin
//
// Stores Google 3D Tiles mesh geometry captured during the 2-pass offline
// drape so that the drape pass can re-run without hitting Google again.
//
// Endpoints:
//   GET    /api/drape-cache/runs                          list manifests
//   GET    /api/drape-cache/runs/:id/manifest.json        manifest
//   GET    /api/drape-cache/runs/:id/chunks/:file         chunk .glb
//   POST   /api/drape-cache/runs                          init run  {id,name}
//   POST   /api/drape-cache/runs/:id/chunks?n=<i>         upload chunk (binary)
//   POST   /api/drape-cache/runs/:id/manifest             finalize manifest
// ---------------------------------------------------------------------------
function drapeCachePlugin() {
  return {
    name: 'drape-cache',
    configureServer(server: import('vite').ViteDevServer) {
      void fs.mkdir(DRAPE_CACHE_DIR, { recursive: true });

      server.httpServer?.once('close', () => {});

      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const match = (re: RegExp) => url.pathname.match(re);

        try {
          if (url.pathname === '/api/drape-cache/runs') {
            if (req.method === 'GET') {
              sendJson(res, await listCacheRuns());
              return;
            }
            if (req.method === 'POST') {
              const body = await readJson(req) as { id: string; name: string };
              const dir = path.join(DRAPE_CACHE_DIR, body.id);
              await fs.mkdir(path.join(dir, 'chunks'), { recursive: true });
              sendJson(res, { id: body.id });
              return;
            }
          }

          let m = match(/^\/api\/drape-cache\/runs\/([^/]+)\/manifest\.json$/);
          if (req.method === 'GET' && m) {
            const file = path.join(DRAPE_CACHE_DIR, m[1], 'manifest.json');
            const data = await fs.readFile(file);
            res.setHeader('Content-Type', 'application/json');
            res.end(data);
            return;
          }

          m = match(/^\/api\/drape-cache\/runs\/([^/]+)\/chunks\/([^/]+)$/);
          if (req.method === 'GET' && m) {
            const file = path.join(DRAPE_CACHE_DIR, m[1], 'chunks', m[2]);
            const data = await fs.readFile(file);
            res.setHeader('Content-Type', 'model/gltf-binary');
            res.end(data);
            return;
          }

          m = match(/^\/api\/drape-cache\/runs\/([^/]+)\/chunks$/);
          if (req.method === 'POST' && m) {
            const n = Number(url.searchParams.get('n'));
            if (!Number.isInteger(n) || n <= 0) {
              sendJson(res, { error: 'Invalid chunk index' }, 400);
              return;
            }
            const file = path.join(DRAPE_CACHE_DIR, m[1], 'chunks', `chunk-${String(n).padStart(4, '0')}.glb`);
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
            }
            await fs.writeFile(file, Buffer.concat(chunks));
            sendJson(res, { n });
            return;
          }

          m = match(/^\/api\/drape-cache\/runs\/([^/]+)\/manifest$/);
          if (req.method === 'POST' && m) {
            const body = await readJson(req);
            const file = path.join(DRAPE_CACHE_DIR, m[1], 'manifest.json');
            await fs.writeFile(file, JSON.stringify(body, null, 2));
            sendJson(res, { id: m[1] });
            return;
          }
        } catch (e) {
          console.error('[drape-cache] request failed', e);
          sendJson(res, { error: e instanceof Error ? e.message : String(e) }, 500);
          return;
        }

        next();
      });
    },
  };
}

interface CacheRunSummary {
  id: string;
  name: string;
  createdAt: string;
  chunkCount: number;
  pointCount: number;
}

async function listCacheRuns(): Promise<CacheRunSummary[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(DRAPE_CACHE_DIR, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: CacheRunSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(
        await fs.readFile(path.join(DRAPE_CACHE_DIR, entry.name, 'manifest.json'), 'utf8'),
      ) as Record<string, unknown>;
    } catch {
      continue;
    }
    summaries.push({
      id: entry.name,
      name: String(manifest.name ?? entry.name),
      createdAt: String(manifest.createdAt ?? ''),
      chunkCount: Array.isArray(manifest.chunks) ? (manifest.chunks as unknown[]).length : 0,
      pointCount: Array.isArray(manifest.points) ? (manifest.points as unknown[]).length : 0,
    });
  }

  summaries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return summaries;
}
