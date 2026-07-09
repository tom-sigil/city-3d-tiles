import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import {
  GoogleCloudAuthPlugin,
  ReorientationPlugin,
} from '3d-tiles-renderer/plugins';
import {
  ecefToLatLonHeight,
  ecefToScene,
  latLonToEcef,
  sceneToEcef,
} from '../trains/latLongToEcef';

const GOOGLE_API_KEY = import.meta.env.VITE_GOOGLE_API_KEY as string | undefined;
const TILESET_URL = 'https://tile.googleapis.com/v1/3dtiles/root.json';
const TRACKS_URL = '/tracks.geojson';

const PICCADILLY = { lat: 53.4774, lon: -2.2309, height: 50 };
const PROTOTYPE_RADIUS_M = 1800;
const DENSIFY_SPACING_M = 10;
const TRACK_OFFSET_M = 2;
const RAY_HEIGHT_M = 300;
const RAY_FAR_M = 700;
const MAX_HEIGHT_DELTA_M = 180;
const TILE_SETTLE_MS = 18_000;

interface GeoJSONLineString {
  type: 'LineString';
  coordinates: number[][];
}

interface GeoJSONMultiLineString {
  type: 'MultiLineString';
  coordinates: number[][][];
}

interface GeoJSONFeature {
  type: 'Feature';
  geometry: GeoJSONLineString | GeoJSONMultiLineString;
  properties: Record<string, unknown>;
}

interface GeoJSONCollection {
  type: 'FeatureCollection';
  features: GeoJSONFeature[];
}

interface WorkPoint {
  lon: number;
  lat: number;
  approx: THREE.Vector3;
  drapedHeight: number | null;
}

interface WorkLine {
  points: WorkPoint[];
}

interface WorkFeature {
  properties: Record<string, unknown>;
  lines: WorkLine[];
}

const runButton = document.getElementById('run-drape') as HTMLButtonElement;
const statusEl = document.getElementById('status')!;
const canvas = document.getElementById('preview') as HTMLCanvasElement;

function setStatus(message: string): void {
  statusEl.textContent = message;
}

function appendStatus(message: string): void {
  statusEl.textContent = `${statusEl.textContent}\n${message}`;
}

runButton.addEventListener('click', () => {
  runButton.disabled = true;
  runDrape().catch((e) => {
    console.error(e);
    appendStatus(`Failed: ${e instanceof Error ? e.message : String(e)}`);
  }).finally(() => {
    runButton.disabled = false;
  });
});

async function runDrape(): Promise<void> {
  if (!GOOGLE_API_KEY) {
    setStatus('VITE_GOOGLE_API_KEY is not set. Add it to .env before running this tool.');
    return;
  }

  setStatus('Loading and preparing Manchester Piccadilly track geometry...');
  const source = await loadTracks();
  const work = buildWorkFeatures(source);
  const points = uniquePoints(work);
  appendStatus(`Prepared ${work.length} features, ${countLines(work)} line chunks, ${points.length} unique drape points.`);

  appendStatus('Loading Google 3D Tiles around Manchester Piccadilly...');
  const context = createTilesContext();
  await settleTiles(context);
  appendStatus(
    `Tiles loaded: ${context.tilesRenderer.visibleTiles.size} visible, ${context.tilesRenderer.activeTiles.size} active.`,
  );

  appendStatus('Raycasting track points onto Google mesh...');
  const stats = await drapePoints(points, context.tilesRenderer.group, (done, total, hits) => {
    setStatus(
      `Prepared ${work.length} features, ${countLines(work)} line chunks, ${points.length} unique drape points.\n` +
      `Tiles loaded: ${context.tilesRenderer.visibleTiles.size} visible, ${context.tilesRenderer.activeTiles.size} active.\n` +
      `Raycasting: ${done}/${total} points, ${hits} hits.`,
    );
  });

  const output = buildOutput(source, work, stats);
  appendStatus('Saving drape run to Postgres...');
  const saved = await saveDrapeRun(points, output.metadata);
  appendStatus(`Saved drape run ${saved.runId} with ${saved.points} points.`);

  downloadJson(output, 'tracks-draped-manchester-piccadilly.geojson');
  appendStatus(`Done. Draped ${stats.hits}/${stats.total} unique points. Download started.`);
}

async function loadTracks(): Promise<GeoJSONCollection> {
  const resp = await fetch(TRACKS_URL);
  if (!resp.ok) throw new Error(`tracks fetch ${resp.status}`);
  return (await resp.json()) as GeoJSONCollection;
}

function buildWorkFeatures(source: GeoJSONCollection): WorkFeature[] {
  const output: WorkFeature[] = [];

  for (const feature of source.features) {
    const lines: WorkLine[] = [];
    for (const line of getLineStrings(feature.geometry)) {
      const densified = densifyLine(line);
      let current: WorkPoint[] = [];

      for (const coord of densified) {
        const lon = coord[0];
        const lat = coord[1];
        if (distanceMetres(PICCADILLY.lat, PICCADILLY.lon, lat, lon) <= PROTOTYPE_RADIUS_M) {
          current.push(makeWorkPoint(lon, lat));
        } else if (current.length > 0) {
          if (current.length > 1) lines.push({ points: current });
          current = [];
        }
      }

      if (current.length > 1) lines.push({ points: current });
    }

    if (lines.length > 0) {
      output.push({ properties: feature.properties, lines });
    }
  }

  return output;
}

function makeWorkPoint(lon: number, lat: number): WorkPoint {
  return {
    lon,
    lat,
    approx: new THREE.Vector3(),
    drapedHeight: null,
  };
}

function uniquePoints(features: WorkFeature[]): WorkPoint[] {
  const points: WorkPoint[] = [];
  const seen = new Map<string, WorkPoint>();

  for (const feature of features) {
    for (const line of feature.lines) {
      for (let i = 0; i < line.points.length; i++) {
        const point = line.points[i];
        const key = `${point.lon.toFixed(7)},${point.lat.toFixed(7)}`;
        const existing = seen.get(key);
        if (existing) {
          line.points[i] = existing;
        } else {
          seen.set(key, point);
          points.push(point);
        }
      }
    }
  }

  return points;
}

function createTilesContext(): { renderer: THREE.WebGLRenderer; camera: THREE.PerspectiveCamera; tilesRenderer: TilesRenderer } {
  const scene = new THREE.Scene();
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const camera = new THREE.PerspectiveCamera(40, canvas.clientWidth / canvas.clientHeight, 1, 100_000);
  camera.position.set(0, 3500, 1);
  camera.up.set(0, 0, -1);
  camera.lookAt(0, 0, 0);

  const tilesRenderer = new TilesRenderer(TILESET_URL);
  tilesRenderer.registerPlugin(
    new GoogleCloudAuthPlugin({
      apiToken: GOOGLE_API_KEY!,
      useRecommendedSettings: true,
      autoRefreshToken: true,
    }),
  );
  tilesRenderer.registerPlugin(
    new ReorientationPlugin({
      lat: (PICCADILLY.lat * Math.PI) / 180,
      lon: (PICCADILLY.lon * Math.PI) / 180,
      height: PICCADILLY.height,
      recenter: true,
    }),
  );
  tilesRenderer.setCamera(camera);
  tilesRenderer.setResolutionFromRenderer(camera, renderer);
  scene.add(tilesRenderer.group);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1));

  tilesRenderer.addEventListener('load-error', (e) => {
    console.warn('[offline-drape] tile load error', e.url, e.error);
  });

  Object.assign(window, { __offlineDrapeScene: scene, __offlineDrapeTiles: tilesRenderer });

  return { renderer, camera, tilesRenderer };
}

async function settleTiles(context: { renderer: THREE.WebGLRenderer; camera: THREE.Camera; tilesRenderer: TilesRenderer }): Promise<void> {
  const scene = (window as unknown as { __offlineDrapeScene: THREE.Scene }).__offlineDrapeScene;
  const start = performance.now();
  let rootSeen = false;
  let stableFrames = 0;
  let previousVisible = -1;
  let previousActive = -1;

  while (performance.now() - start < TILE_SETTLE_MS) {
    context.tilesRenderer.update();
    context.renderer.render(scene, context.camera);

    if (context.tilesRenderer.root) rootSeen = true;
    const visible = context.tilesRenderer.visibleTiles.size;
    const active = context.tilesRenderer.activeTiles.size;
    if (rootSeen && visible === previousVisible && active === previousActive && active > 0) {
      stableFrames++;
    } else {
      stableFrames = 0;
    }

    previousVisible = visible;
    previousActive = active;
    if (stableFrames > 90) break;
    await nextFrame();
  }

  context.tilesRenderer.group.updateMatrixWorld(true);
}

async function drapePoints(
  points: WorkPoint[],
  tilesGroup: THREE.Object3D,
  onProgress: (done: number, total: number, hits: number) => void,
): Promise<{ total: number; hits: number; misses: number }> {
  const raycaster = new THREE.Raycaster();
  const up = new THREE.Vector3(0, 1, 0);
  const down = new THREE.Vector3(0, -1, 0);
  const origin = new THREE.Vector3();
  let hits = 0;

  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    point.approx.copy(ecefToScene(latLonToEcef(point.lat, point.lon, PICCADILLY.height + TRACK_OFFSET_M), tilesGroup));
    origin.copy(point.approx).addScaledVector(up, RAY_HEIGHT_M);
    raycaster.set(origin, down);
    raycaster.near = 0;
    raycaster.far = RAY_FAR_M;

    const hit = raycaster
      .intersectObject(tilesGroup, true)
      .find((candidate) => Math.abs(candidate.point.y - point.approx.y) <= MAX_HEIGHT_DELTA_M);

    if (hit) {
      const drapedScene = hit.point.clone().addScaledVector(up, TRACK_OFFSET_M);
      point.drapedHeight = ecefToLatLonHeight(sceneToEcef(drapedScene, tilesGroup)).height;
      hits++;
    }

    if (i % 50 === 0) {
      onProgress(i + 1, points.length, hits);
      await nextFrame();
    }
  }

  onProgress(points.length, points.length, hits);
  return { total: points.length, hits, misses: points.length - hits };
}

function buildOutput(
  source: GeoJSONCollection,
  features: WorkFeature[],
  stats: { total: number; hits: number; misses: number },
): GeoJSONCollection & { metadata: Record<string, unknown> } {
  return {
    type: 'FeatureCollection',
    metadata: {
      generatedAt: new Date().toISOString(),
      source: TRACKS_URL,
      sourceFeatureCount: source.features.length,
      area: 'Manchester Piccadilly prototype',
      center: PICCADILLY,
      radiusMetres: PROTOTYPE_RADIUS_M,
      densifySpacingMetres: DENSIFY_SPACING_M,
      outputCoordinateFormat: '[lon, lat, drapedHeightMetres]',
      drapeStats: stats,
    },
    features: features.map((feature) => ({
      type: 'Feature',
      properties: {
        ...feature.properties,
        drape_source: 'google_photorealistic_3d_tiles_prototype',
      },
      geometry: {
        type: 'MultiLineString',
        coordinates: feature.lines.map((line) => line.points.map((point) => [
          point.lon,
          point.lat,
          point.drapedHeight ?? PICCADILLY.height + TRACK_OFFSET_M,
        ])),
      },
    })),
  };
}

async function saveDrapeRun(
  points: WorkPoint[],
  metadata: Record<string, unknown>,
): Promise<{ runId: number; points: number }> {
  const resp = await fetch('/api/drape-runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Manchester Piccadilly prototype',
      source: TRACKS_URL,
      center: { lat: PICCADILLY.lat, lon: PICCADILLY.lon },
      radiusMetres: PROTOTYPE_RADIUS_M,
      densifySpacingMetres: DENSIFY_SPACING_M,
      metadata,
      points: points.map((point) => ({
        lon: point.lon,
        lat: point.lat,
        drapedHeight: point.drapedHeight,
        hit: point.drapedHeight != null,
      })),
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`save drape run ${resp.status}: ${text}`);
  }

  return (await resp.json()) as { runId: number; points: number };
}

function downloadJson(value: unknown, filename: string): void {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function getLineStrings(geometry: GeoJSONLineString | GeoJSONMultiLineString): number[][][] {
  if (geometry.type === 'LineString') return [geometry.coordinates];
  return geometry.coordinates;
}

function densifyLine(coords: number[][]): number[][] {
  if (coords.length < 2) return coords;

  const output: number[][] = [coords[0]];
  for (let i = 0; i < coords.length - 1; i++) {
    const start = coords[i];
    const end = coords[i + 1];
    const distance = distanceMetres(start[1], start[0], end[1], end[0]);
    const steps = Math.max(1, Math.ceil(distance / DENSIFY_SPACING_M));

    for (let step = 1; step <= steps; step++) {
      const t = step / steps;
      output.push([
        THREE.MathUtils.lerp(start[0], end[0], t),
        THREE.MathUtils.lerp(start[1], end[1], t),
      ]);
    }
  }

  return output;
}

function distanceMetres(latA: number, lonA: number, latB: number, lonB: number): number {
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

function countLines(features: WorkFeature[]): number {
  return features.reduce((sum, feature) => sum + feature.lines.length, 0);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}
