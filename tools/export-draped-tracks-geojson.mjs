import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const { Pool } = pg;

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://city_tiles:city_tiles@localhost:5432/city_tiles';
const INPUT_PATH = process.env.TRACKS_INPUT ?? 'public/tracks.geojson';
const OUTPUT_PATH = process.env.TRACKS_DRAPED_OUTPUT ?? 'public/tracks-draped.geojson';
const RUN_ID = process.env.DRAPE_RUN_ID ? Number(process.env.DRAPE_RUN_ID) : null;
const FALLBACK_HEIGHT = Number(process.env.TRACKS_DRAPED_FALLBACK_HEIGHT ?? 52);
const DENSIFY_SPACING_M = Number(process.env.TRACKS_DRAPED_DENSIFY_SPACING_M ?? 50);

const pool = new Pool({ connectionString: DATABASE_URL });

try {
  const runId = RUN_ID ?? (await latestRunId());
  if (!runId) throw new Error('No drape run found. Run the offline draping tool first.');

  const points = await loadDrapePoints(runId);
  const source = JSON.parse(await fs.readFile(INPUT_PATH, 'utf8'));
  const features = buildDrapedFeatures(source.features ?? [], points);

  const output = {
    type: 'FeatureCollection',
    metadata: {
      generatedAt: new Date().toISOString(),
      source: INPUT_PATH,
      drapeRunId: runId,
      coordinateFormat: '[lon, lat, effectiveDrapeHeightMetres]',
      pointCount: points.size,
      featureCount: features.length,
    },
    features,
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(output)}\n`);
  console.log(`[tracks] wrote ${features.length} draped features to ${OUTPUT_PATH} from run ${runId}`);
} finally {
  await pool.end();
}

async function latestRunId() {
  const result = await pool.query('select id from track_drape_runs order by created_at desc, id desc limit 1');
  return result.rows[0]?.id ?? null;
}

async function loadDrapePoints(runId) {
  const result = await pool.query(
    `
      select
        lon,
        lat,
        coalesce(edited_height_m, draped_height_m) as effective_height,
        edited_height_m is not null as edited,
        hit,
        edit_status
      from track_drape_points
      where run_id = $1
    `,
    [runId],
  );

  const points = new Map();
  for (const row of result.rows) {
    points.set(pointKey(row.lon, row.lat), {
      height: row.effective_height == null ? FALLBACK_HEIGHT : Number(row.effective_height),
      hit: Boolean(row.hit),
      edited: Boolean(row.edited),
      status: row.edit_status,
    });
  }
  return points;
}

function buildDrapedFeatures(features, points) {
  const output = [];

  for (const feature of features) {
    const drapedLines = [];
    for (const line of getLineStrings(feature.geometry)) {
      const densified = densifyLine(line);
      let current = [];

      for (const coord of densified) {
        const drape = points.get(pointKey(coord[0], coord[1]));
        if (drape) {
          current.push([coord[0], coord[1], drape.height]);
        } else if (current.length > 0) {
          if (current.length > 1) drapedLines.push(current);
          current = [];
        }
      }

      if (current.length > 1) drapedLines.push(current);
    }

    if (drapedLines.length > 0) {
      output.push({
        type: 'Feature',
        properties: {
          ...(feature.properties ?? {}),
          drape_source: 'track_drape_points',
        },
        geometry: {
          type: 'MultiLineString',
          coordinates: drapedLines,
        },
      });
    }
  }

  return output;
}

function getLineStrings(geometry) {
  if (!geometry) return [];
  if (geometry.type === 'LineString') return [geometry.coordinates];
  if (geometry.type === 'MultiLineString') return geometry.coordinates;
  return [];
}

function pointKey(lon, lat) {
  return `${Number(lon).toFixed(7)},${Number(lat).toFixed(7)}`;
}

function densifyLine(coords) {
  if (coords.length < 2) return coords;

  const output = [coords[0]];
  for (let i = 0; i < coords.length - 1; i++) {
    const start = coords[i];
    const end = coords[i + 1];
    const distance = distanceMetres(start[1], start[0], end[1], end[0]);
    const steps = Math.max(1, Math.ceil(distance / DENSIFY_SPACING_M));

    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      output.push([
        start[0] + (end[0] - start[0]) * t,
        start[1] + (end[1] - start[1]) * t,
      ]);
    }
  }

  return output;
}

function distanceMetres(latA, lonA, latB, lonB) {
  const r = 6_371_000;
  const phiA = (latA * Math.PI) / 180;
  const phiB = (latB * Math.PI) / 180;
  const dPhi = ((latB - latA) * Math.PI) / 180;
  const dLambda = ((lonB - lonA) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(phiA) * Math.cos(phiB) * Math.sin(dLambda / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
