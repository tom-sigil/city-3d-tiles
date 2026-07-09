import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const { Pool } = pg;

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://city_tiles:city_tiles@localhost:5432/city_tiles';
const SOURCE_TABLE = process.env.TRACKS_SOURCE_TABLE ?? 'nwr_gtcl';
const SOURCE_SRID = Number(process.env.TRACKS_SOURCE_SRID ?? 27700);
const OUTPUT_PATH = process.env.TRACKS_OUTPUT ?? 'public/tracks.geojson';
const BBOX = parseBbox(process.env.TRACKS_BBOX ?? '-3.18,52.85,-1.62,54.02');

if (!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(SOURCE_TABLE)) {
  throw new Error(`Invalid TRACKS_SOURCE_TABLE: ${SOURCE_TABLE}`);
}

const pool = new Pool({ connectionString: DATABASE_URL });

try {
  const result = await pool.query(
    `
      with params as (
        select st_transform(st_makeenvelope($1, $2, $3, $4, 4326), $5::integer) as bbox
      ), clipped as (
        select
          t.id,
          t.asset_id,
          t.elr,
          t.track_id,
          st_multi(st_collectionextract(st_intersection(t.geom, p.bbox), 2)) as geom
        from ${SOURCE_TABLE} t
        cross join params p
        where st_intersects(t.geom, p.bbox)
      )
      select jsonb_build_object(
        'type', 'Feature',
        'geometry', st_asgeojson(st_transform(geom, 4326), 9)::jsonb,
        'properties', jsonb_strip_nulls(jsonb_build_object(
          'id', id,
          'asset_id', asset_id,
          'elr', elr,
          'track_id', track_id
        ))
      ) as feature
      from clipped
      where not st_isempty(geom)
      order by elr nulls last, track_id nulls last, id
    `,
    [BBOX.minLon, BBOX.minLat, BBOX.maxLon, BBOX.maxLat, SOURCE_SRID],
  );

  const geojson = {
    type: 'FeatureCollection',
    metadata: {
      generatedAt: new Date().toISOString(),
      sourceTable: SOURCE_TABLE,
      sourceSrid: SOURCE_SRID,
      bbox: BBOX,
    },
    features: result.rows.map((row) => row.feature),
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, `${JSON.stringify(geojson)}\n`);
  console.log(`[tracks] wrote ${geojson.features.length} features to ${OUTPUT_PATH}`);
} finally {
  await pool.end();
}

function parseBbox(value) {
  const parts = value.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) {
    throw new Error('TRACKS_BBOX must be minLon,minLat,maxLon,maxLat');
  }

  const [minLon, minLat, maxLon, maxLat] = parts;
  return { minLon, minLat, maxLon, maxLat };
}
