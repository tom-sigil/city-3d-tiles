import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import {
  GoogleCloudAuthPlugin,
  ReorientationPlugin,
  LoadRegionPlugin,
  SphereRegion,
} from '3d-tiles-renderer/plugins';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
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
const DENSIFY_SPACING_M = 50;
const TRACK_OFFSET_M = 2;
const RAY_HEIGHT_M = 300;
const RAY_FAR_M = 700;
const MAX_HEIGHT_DELTA_M = 180;

const CAPTURE_ERROR_TARGET = 1;
const CAPTURE_CHUNK_SIZE = 40;
const CAPTURE_MARGIN_M = 250;
const TILE_SETTLE_MS = 14_000;
const STABLE_FRAMES = 60;
const BOOTSTRAP_SETTLE_MS = 8_000;

const CACHE_API = '/api/drape-cache/runs';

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
}

interface ChunkRecord {
  file: string;
  pointCount: number;
}

interface Manifest {
  id: string;
  name: string;
  createdAt: string;
  source: string;
  center: { lat: number; lon: number; height: number };
  radiusMetres: number;
  densifySpacingMetres: number;
  errorTarget: number;
  groupMatrix: number[];
  points: Array<{ lon: number; lat: number }>;
  chunks: ChunkRecord[];
  drapeStats: { total: number; hits: number; misses: number };
}

interface ManifestSummary {
  id: string;
  name: string;
  createdAt: string;
  chunkCount: number;
  pointCount: number;
}

const captureButton = document.getElementById('run-capture') as HTMLButtonElement;
const drapeButton = document.getElementById('run-drape') as HTMLButtonElement;
const manifestSelect = document.getElementById('manifest-select') as HTMLSelectElement;
const statusEl = document.getElementById('status')!;
const canvas = document.getElementById('preview') as HTMLCanvasElement;

function setStatus(message: string): void {
  statusEl.textContent = message;
}
function appendStatus(message: string): void {
  statusEl.textContent = `${statusEl.textContent}\n${message}`;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function loadTracks(): Promise<GeoJSONCollection> {
  const resp = await fetch(TRACKS_URL);
  if (!resp.ok) throw new Error(`tracks fetch ${resp.status}`);
  return (await resp.json()) as GeoJSONCollection;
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
  const a = Math.sin(dPhi / 2) ** 2 + Math.cos(phiA) * Math.cos(phiB) * Math.sin(dLambda / 2) ** 2;
  return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function collectUniquePoints(source: GeoJSONCollection): WorkPoint[] {
  const points: WorkPoint[] = [];
  const seen = new Map<string, WorkPoint>();
  for (const feature of source.features) {
    for (const line of getLineStrings(feature.geometry)) {
      for (const coord of densifyLine(line)) {
        const lon = coord[0];
        const lat = coord[1];
        if (distanceMetres(PICCADILLY.lat, PICCADILLY.lon, lat, lon) > PROTOTYPE_RADIUS_M) continue;
        const key = `${lon.toFixed(7)},${lat.toFixed(7)}`;
        if (seen.has(key)) continue;
        const point: WorkPoint = { lon, lat, approx: new THREE.Vector3() };
        seen.set(key, point);
        points.push(point);
      }
    }
  }
  return points;
}

// ---------------------------------------------------------------------------
// Capture pass — download Google high-LOD geometry along the path to disk.
// ---------------------------------------------------------------------------

async function runCapture(): Promise<void> {
  if (!GOOGLE_API_KEY) {
    setStatus('VITE_GOOGLE_API_KEY is not set. Add it to .env before running this tool.');
    return;
  }

  setStatus('Loading and preparing Manchester Piccadilly track geometry...');
  const source = await loadTracks();
  const points = collectUniquePoints(source);
  appendStatus(`Prepared ${source.features.length} features, ${points.length} unique drape points.`);

  appendStatus('Initialising Google 3D Tiles (reorienting to Piccadilly)...');
  const context = createTilesContext();
  const regionPlugin = context.regionPlugin;

  appendStatus('Bootstrapping scene frame (loading root tile)...');
  regionPlugin.addRegion(
    new SphereRegion({
      errorTarget: CAPTURE_ERROR_TARGET,
      sphere: new THREE.Sphere(new THREE.Vector3(0, 0, 0), PROTOTYPE_RADIUS_M * 1.5),
    }),
  );
  await settleTiles(context, BOOTSTRAP_SETTLE_MS, 'Bootstrapping scene frame...');
  context.tilesRenderer.group.updateMatrixWorld(true);

  const group = context.tilesRenderer.group;
  for (const point of points) {
    point.approx.copy(ecefToScene(latLonToEcef(point.lat, point.lon, PICCADILLY.height + TRACK_OFFSET_M), group));
  }
  const groupMatrix = Array.from(group.matrixWorld.elements) as number[];

  const manifestId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  appendStatus(`Creating cache run ${manifestId}...`);
  await initCacheRun(manifestId, 'Manchester Piccadilly prototype');

  const chunkCount = Math.ceil(points.length / CAPTURE_CHUNK_SIZE);
  const chunks: ChunkRecord[] = [];
  const basicMaterial = new THREE.MeshBasicMaterial({ color: 0x888888 });

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
    const start = chunkIndex * CAPTURE_CHUNK_SIZE;
    const chunkPoints = points.slice(start, start + CAPTURE_CHUNK_SIZE);
    if (chunkPoints.length === 0) continue;

    const centroid = new THREE.Vector3();
    for (const point of chunkPoints) centroid.add(point.approx);
    centroid.multiplyScalar(1 / chunkPoints.length);
    let maxDist = 0;
    for (const point of chunkPoints) {
      maxDist = Math.max(maxDist, centroid.distanceTo(point.approx));
    }
    const radius = maxDist + CAPTURE_MARGIN_M;

    regionPlugin.clearRegions();
    regionPlugin.addRegion(
      new SphereRegion({
        errorTarget: CAPTURE_ERROR_TARGET,
        sphere: new THREE.Sphere(centroid.clone(), radius),
      }),
    );

    setStatus(
      `Capturing chunk ${chunkIndex + 1}/${chunkCount} — ${chunkPoints.length} points, region radius ${Math.round(radius)}m`,
    );
    await settleTiles(context, TILE_SETTLE_MS, `Capturing chunk ${chunkIndex + 1}/${chunkCount}...`);

    const chunkGroup = collectChunkGeometry(context.tilesRenderer, basicMaterial);
    const meshCount = chunkGroup.children.length;
    const glb = await exportGroupToGlb(chunkGroup);
    const chunkFile = chunkFileName(chunkIndex);
    await uploadChunk(manifestId, chunkIndex, glb);
    chunkGroup.clear();

    chunks.push({ file: chunkFile, pointCount: chunkPoints.length });
    appendStatus(`  chunk ${chunkIndex + 1}: ${meshCount} meshes, ${(glb.byteLength / 1024).toFixed(0)} KB`);
  }

  const manifest: Manifest = {
    id: manifestId,
    name: 'Manchester Piccadilly prototype',
    createdAt: new Date().toISOString(),
    source: TRACKS_URL,
    center: { lat: PICCADILLY.lat, lon: PICCADILLY.lon, height: PICCADILLY.height },
    radiusMetres: PROTOTYPE_RADIUS_M,
    densifySpacingMetres: DENSIFY_SPACING_M,
    errorTarget: CAPTURE_ERROR_TARGET,
    groupMatrix,
    points: points.map((point) => ({ lon: point.lon, lat: point.lat })),
    chunks,
    drapeStats: { total: points.length, hits: 0, misses: points.length },
  };

  await saveManifest(manifest);
  appendStatus(`Done. Captured ${chunks.length} chunks for ${points.length} points. Run the drape pass next.`);
  await refreshManifests();
  manifestSelect.value = manifestId;
}

function createTilesContext(): {
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  tilesRenderer: TilesRenderer;
  regionPlugin: LoadRegionPlugin;
} {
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
  const regionPlugin = new LoadRegionPlugin();
  tilesRenderer.registerPlugin(regionPlugin);
  tilesRenderer.setCamera(camera);
  tilesRenderer.setResolutionFromRenderer(camera, renderer);
  scene.add(tilesRenderer.group);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1));

  tilesRenderer.addEventListener('load-error', (e: { url: string; error: Error }) => {
    console.warn('[offline-drape-2pass] tile load error', e.url, e.error);
  });

  Object.assign(window, { __offlineDrape2passScene: scene, __offlineDrape2passTiles: tilesRenderer });

  return { renderer, camera, tilesRenderer, regionPlugin };
}

async function settleTiles(
  context: {
    renderer: THREE.WebGLRenderer;
    camera: THREE.Camera;
    tilesRenderer: TilesRenderer;
  },
  maxMs: number,
  progressLabel: string,
): Promise<void> {
  const scene = (window as unknown as { __offlineDrape2passScene: THREE.Scene }).__offlineDrape2passScene;
  const start = performance.now();
  let stableFrames = 0;
  let previousVisible = -1;
  let previousActive = -1;
  let frame = 0;

  while (performance.now() - start < maxMs) {
    context.tilesRenderer.update();
    context.renderer.render(scene, context.camera);

    const visible = context.tilesRenderer.visibleTiles.size;
    const active = context.tilesRenderer.activeTiles.size;
    if (visible === previousVisible && active === previousActive && active > 0) {
      stableFrames++;
    } else {
      stableFrames = 0;
    }
    previousVisible = visible;
    previousActive = active;

    frame++;
    if (stableFrames >= STABLE_FRAMES) break;
    if (frame % 15 === 0) {
      setStatus(`${progressLabel}\nTiles: ${visible} visible, ${active} active.`);
    }
    await nextFrame();
  }

  context.tilesRenderer.group.updateMatrixWorld(true);
}

function collectChunkGeometry(tilesRenderer: TilesRenderer, material: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  const seen = new Set<THREE.BufferGeometry>();
  for (const tile of tilesRenderer.visibleTiles) {
    const scene = (tile as unknown as { engineData?: { scene?: THREE.Object3D } }).engineData?.scene;
    if (!scene) continue;
    scene.updateMatrixWorld(true);
    scene.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      if (seen.has(mesh.geometry)) return;
      seen.add(mesh.geometry);
      const clone = new THREE.Mesh(mesh.geometry, material);
      clone.matrix.copy(mesh.matrixWorld);
      clone.matrixAutoUpdate = false;
      group.add(clone);
    });
  }
  return group;
}

function exportGroupToGlb(group: THREE.Object3D): Promise<ArrayBuffer> {
  const exporter = new GLTFExporter();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    exporter.parse(
      group,
      (result) => resolve(result as ArrayBuffer),
      (error) => reject(error),
      { binary: true },
    );
  });
}

function chunkFileName(chunkIndex: number): string {
  return `chunk-${String(chunkIndex + 1).padStart(4, '0')}.glb`;
}

async function initCacheRun(manifestId: string, name: string): Promise<void> {
  const resp = await fetch(`${CACHE_API}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: manifestId, name }),
  });
  if (!resp.ok) throw new Error(`init cache run ${resp.status}: ${await resp.text()}`);
}

async function uploadChunk(manifestId: string, chunkIndex: number, glb: ArrayBuffer): Promise<void> {
  const resp = await fetch(`${CACHE_API}/${manifestId}/chunks?n=${chunkIndex + 1}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: glb,
  });
  if (!resp.ok) throw new Error(`upload chunk ${resp.status}: ${await resp.text()}`);
}

async function saveManifest(manifest: Manifest): Promise<void> {
  const resp = await fetch(`${CACHE_API}/${manifest.id}/manifest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(manifest),
  });
  if (!resp.ok) throw new Error(`save manifest ${resp.status}: ${await resp.text()}`);
}

// ---------------------------------------------------------------------------
// Drape pass — raycast track points against cached geometry (no Google).
// ---------------------------------------------------------------------------

async function runDrape(): Promise<void> {
  const manifestId = manifestSelect.value;
  if (!manifestId) {
    setStatus('No cached capture run selected. Run the capture pass first.');
    return;
  }

  setStatus('Loading capture manifest...');
  const manifest = await fetchJson<Manifest>(`${CACHE_API}/${manifestId}/manifest.json`);
  if (!manifest.points?.length || !manifest.chunks?.length || !manifest.groupMatrix?.length) {
    setStatus('Manifest is incomplete. Re-run the capture pass.');
    return;
  }

  const frame = new THREE.Object3D();
  frame.matrix.fromArray(manifest.groupMatrix);
  frame.matrixAutoUpdate = false;
  frame.updateMatrixWorld(true);

  const scene = new THREE.Scene();
  const root = new THREE.Group();
  scene.add(root);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
  const camera = new THREE.PerspectiveCamera(40, canvas.clientWidth / canvas.clientHeight, 1, 100_000);
  camera.position.set(0, 1200, 1200);
  camera.up.set(0, 0, -1);
  camera.lookAt(0, 0, 0);

  const loader = new GLTFLoader();
  for (let i = 0; i < manifest.chunks.length; i++) {
    const chunk = manifest.chunks[i];
    setStatus(`Loading cached geometry ${i + 1}/${manifest.chunks.length} (${chunk.file})...`);
    const glb = await fetchArrayBuffer(`${CACHE_API}/${manifestId}/chunks/${chunk.file}`);
    const gltf = await parseGlb(loader, glb);
    root.add(gltf.scene);
  }
  appendStatus(`Loaded ${manifest.chunks.length} cached chunks into scene.`);

  root.updateMatrixWorld(true);

  const raycaster = new THREE.Raycaster();
  const up = new THREE.Vector3(0, 1, 0);
  const down = new THREE.Vector3(0, -1, 0);
  const origin = new THREE.Vector3();
  let hits = 0;

  const drapePoints: DrapePoint[] = manifest.points.map((point) => ({
    lon: point.lon,
    lat: point.lat,
    drapedHeight: null as number | null,
  }));

  for (let i = 0; i < drapePoints.length; i++) {
    const point = drapePoints[i];
    const approx = ecefToScene(latLonToEcef(point.lat, point.lon, PICCADILLY.height + TRACK_OFFSET_M), frame);
    origin.copy(approx).addScaledVector(up, RAY_HEIGHT_M);
    raycaster.set(origin, down);
    raycaster.near = 0;
    raycaster.far = RAY_FAR_M;

    const hit = raycaster
      .intersectObject(root, true)
      .find((candidate) => Math.abs(candidate.point.y - approx.y) <= MAX_HEIGHT_DELTA_M);

    if (hit) {
      const drapedScene = hit.point.clone().addScaledVector(up, TRACK_OFFSET_M);
      point.drapedHeight = ecefToLatLonHeight(sceneToEcef(drapedScene, frame)).height;
      hits++;
    }

    if (i % 50 === 0) {
      setStatus(`Raycasting: ${i + 1}/${drapePoints.length} points, ${hits} hits.`);
      renderer.render(scene, camera);
      await nextFrame();
    }
  }

  const stats = { total: drapePoints.length, hits, misses: drapePoints.length - hits };
  appendStatus(`Draped ${hits}/${drapePoints.length} unique points. Saving drape run to Postgres...`);
  const saved = await saveDrapeRun(manifest, drapePoints, stats);
  appendStatus(`Saved drape run ${saved.runId} with ${saved.points} points.`);
  appendStatus('Run `npm run tracks:export:draped` to regenerate the render file.');
  setStatus(`Done. Draped ${hits}/${drapePoints.length} points (drape run ${saved.runId}).`);

  renderer.render(scene, camera);
}

function parseGlb(loader: GLTFLoader, data: ArrayBuffer): Promise<GLTF> {
  return new Promise((resolve, reject) => {
    loader.parse(
      data,
      '',
      (gltf) => resolve(gltf),
      (error) => reject(error),
    );
  });
}

interface GLTF {
  scene: THREE.Group;
  scenes: THREE.Group[];
  parser: unknown;
}

async function saveDrapeRun(
  manifest: Manifest,
  drapePoints: DrapePoint[],
  stats: { total: number; hits: number; misses: number },
): Promise<{ runId: number; points: number }> {
  const resp = await fetch('/api/drape-runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `${manifest.name} (offline 2-pass)`,
      source: manifest.source,
      center: { lat: manifest.center.lat, lon: manifest.center.lon },
      radiusMetres: manifest.radiusMetres,
      densifySpacingMetres: manifest.densifySpacingMetres,
      metadata: {
        generatedAt: manifest.createdAt,
        captureErrorTarget: manifest.errorTarget,
        chunkCount: manifest.chunks.length,
        groupMatrix: manifest.groupMatrix,
        drapeStats: stats,
        drape_source: 'google_3d_tiles_offline_cache_2pass',
      },
      points: drapePoints.map((point) => ({
        lon: point.lon,
        lat: point.lat,
        drapedHeight: point.drapedHeight,
        hit: point.drapedHeight != null,
      })),
    }),
  });
  if (!resp.ok) throw new Error(`save drape run ${resp.status}: ${await resp.text()}`);
  return (await resp.json()) as { runId: number; points: number };
}

interface DrapePoint {
  lon: number;
  lat: number;
  drapedHeight: number | null;
}

async function fetchJson<T>(url: string): Promise<T> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`fetch ${url} ${resp.status}`);
  return (await resp.json()) as T;
}

async function fetchArrayBuffer(url: string): Promise<ArrayBuffer> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`fetch ${url} ${resp.status}`);
  return await resp.arrayBuffer();
}

async function refreshManifests(): Promise<void> {
  const manifests = await fetchJson<ManifestSummary[]>(`${CACHE_API}`);
  manifestSelect.innerHTML = '';
  if (manifests.length === 0) {
    const option = document.createElement('option');
    option.textContent = 'No captures yet — run the capture pass';
    manifestSelect.appendChild(option);
    return;
  }
  for (const summary of manifests) {
    const option = document.createElement('option');
    option.value = summary.id;
    option.textContent = `${summary.id} — ${summary.name} (${summary.chunkCount} chunks, ${summary.pointCount} pts)`;
    manifestSelect.appendChild(option);
  }
}

captureButton.addEventListener('click', () => {
  captureButton.disabled = true;
  runCapture()
    .catch((e) => {
      console.error(e);
      appendStatus(`Capture failed: ${e instanceof Error ? e.message : String(e)}`);
    })
    .finally(() => {
      captureButton.disabled = false;
    });
});

drapeButton.addEventListener('click', () => {
  drapeButton.disabled = true;
  runDrape()
    .catch((e) => {
      console.error(e);
      appendStatus(`Drape failed: ${e instanceof Error ? e.message : String(e)}`);
    })
    .finally(() => {
      drapeButton.disabled = false;
    });
});

void refreshManifests();
