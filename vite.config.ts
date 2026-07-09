import { defineConfig } from 'vite';
import pg from 'pg';

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://city_tiles:city_tiles@localhost:5432/city_tiles';

export default defineConfig({
  plugins: [drapeApiPlugin()],
  server: {
    port: 5173,
    open: true,
  },
  build: {
    rollupOptions: {
      input: {
        main: 'index.html',
        offlineDrape: 'tools/offline-drape.html',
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
