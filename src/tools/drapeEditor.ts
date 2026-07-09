import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import { GoogleCloudAuthPlugin, ReorientationPlugin } from '3d-tiles-renderer/plugins';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TrackOverlay } from '../trains/tracks';
import { ecefToScene, latLonToEcef } from '../trains/latLongToEcef';

const GOOGLE_API_KEY = import.meta.env.VITE_GOOGLE_API_KEY as string | undefined;
const TILESET_URL = 'https://tile.googleapis.com/v1/3dtiles/root.json';
const DEFAULT_HEIGHT = 50;

interface DrapeRunSummary {
  id: number;
  name: string;
  centerLat: number;
  centerLon: number;
  radiusMetres: number;
}

interface DrapePoint {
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

const app = document.getElementById('app')!;
const statusEl = document.getElementById('status')!;
const selectedEl = document.getElementById('selected')!;
const pointIdEl = document.getElementById('point-id')!;
const rawHeightEl = document.getElementById('raw-height')!;
const effectiveHeightEl = document.getElementById('effective-height')!;
const editedHeightInput = document.getElementById('edited-height') as HTMLInputElement;
const statusSelect = document.getElementById('point-status') as HTMLSelectElement;
const noteInput = document.getElementById('point-note') as HTMLTextAreaElement;
const saveButton = document.getElementById('save-point') as HTMLButtonElement;
const revertButton = document.getElementById('revert-point') as HTMLButtonElement;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#08111f');
const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 1, 100_000);
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
app.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.49;

const pointGroup = new THREE.Group();
pointGroup.name = 'drape-point-overlay';
scene.add(pointGroup);
scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1));
const sun = new THREE.DirectionalLight(0xffffff, 2.0);
sun.position.set(1000, 1200, 600);
scene.add(sun);

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const trackOverlay = new TrackOverlay();
scene.add(trackOverlay.group);

const pointGeometry = new THREE.SphereGeometry(4, 10, 10);
const materials = {
  auto: new THREE.MeshBasicMaterial({ color: '#2bd576', depthTest: false }),
  edited: new THREE.MeshBasicMaterial({ color: '#ffd166', depthTest: false }),
  needs_review: new THREE.MeshBasicMaterial({ color: '#ff8c42', depthTest: false }),
  rejected: new THREE.MeshBasicMaterial({ color: '#ef476f', depthTest: false }),
  miss: new THREE.MeshBasicMaterial({ color: '#8b95a7', depthTest: false }),
};

let tilesRenderer: TilesRenderer | null = null;
let latestRun: DrapeRunSummary | null = null;
let selectedPoint: DrapePoint | null = null;
const pointMeshes = new Map<number, THREE.Mesh>();

void init();

async function init() {
  if (!GOOGLE_API_KEY) {
    statusEl.textContent = 'VITE_GOOGLE_API_KEY is not set.';
    return;
  }

  latestRun = await fetchJson<DrapeRunSummary | null>('/api/drape-runs/latest');
  if (!latestRun) {
    statusEl.textContent = 'No drape runs found. Run the offline draping tool first.';
    return;
  }

  statusEl.textContent = `Loading run ${latestRun.id}: ${latestRun.name}`;
  tilesRenderer = createTiles(latestRun);
  camera.position.set(0, 900, 900);
  controls.target.set(0, 0, 0);
  controls.update();

  await waitForTiles();
  await trackOverlay.load('/tracks-draped.geojson', tilesRenderer.group, DEFAULT_HEIGHT);
  await loadPoints(latestRun);
  animate();
}

function createTiles(run: DrapeRunSummary): TilesRenderer {
  const tiles = new TilesRenderer(TILESET_URL);
  tiles.registerPlugin(new GoogleCloudAuthPlugin({
    apiToken: GOOGLE_API_KEY!,
    useRecommendedSettings: true,
    autoRefreshToken: true,
  }));
  tiles.registerPlugin(new ReorientationPlugin({
    lat: (run.centerLat * Math.PI) / 180,
    lon: (run.centerLon * Math.PI) / 180,
    height: DEFAULT_HEIGHT,
    recenter: true,
  }));
  tiles.setCamera(camera);
  tiles.setResolutionFromRenderer(camera, renderer);
  scene.add(tiles.group);
  return tiles;
}

async function waitForTiles(): Promise<void> {
  const start = performance.now();
  while (tilesRenderer && !tilesRenderer.root && performance.now() - start < 15_000) {
    tilesRenderer.update();
    renderer.render(scene, camera);
    await nextFrame();
  }
  tilesRenderer?.group.updateMatrixWorld(true);
}

async function loadPoints(run: DrapeRunSummary): Promise<void> {
  if (!tilesRenderer) return;
  const bbox = bboxForRun(run);
  const data = await fetchJson<{ points: DrapePoint[] }>(`/api/drape-runs/${run.id}/points?bbox=${bbox}`);

  pointGroup.clear();
  pointMeshes.clear();
  for (const point of data.points) {
    const height = point.effectiveHeight ?? DEFAULT_HEIGHT;
    const mesh = new THREE.Mesh(pointGeometry, materialFor(point));
    mesh.position.copy(ecefToScene(latLonToEcef(point.lat, point.lon, height), tilesRenderer.group));
    mesh.renderOrder = 20;
    mesh.userData.point = point;
    pointMeshes.set(point.id, mesh);
    pointGroup.add(mesh);
  }

  statusEl.textContent = `Run ${run.id}: ${data.points.length} points. Click a point to edit.`;
}

function materialFor(point: DrapePoint): THREE.Material {
  if (!point.hit) return materials.miss;
  if (point.status === 'edited' || point.editedHeight != null) return materials.edited;
  if (point.status === 'needs_review') return materials.needs_review;
  if (point.status === 'rejected') return materials.rejected;
  return materials.auto;
}

renderer.domElement.addEventListener('pointerdown', (e) => {
  pointer.set((e.clientX / window.innerWidth) * 2 - 1, -((e.clientY / window.innerHeight) * 2 - 1));
  raycaster.setFromCamera(pointer, camera);
  const [hit] = raycaster.intersectObjects(pointGroup.children, false);
  if (!hit) return;
  selectPoint((hit.object as THREE.Mesh).userData.point as DrapePoint);
});

function selectPoint(point: DrapePoint): void {
  selectedPoint = point;
  selectedEl.style.display = 'block';
  pointIdEl.textContent = String(point.id);
  rawHeightEl.textContent = formatHeight(point.drapedHeight);
  effectiveHeightEl.textContent = formatHeight(point.effectiveHeight);
  editedHeightInput.value = String(point.editedHeight ?? point.effectiveHeight ?? DEFAULT_HEIGHT);
  statusSelect.value = point.status;
  noteInput.value = point.note ?? '';
}

saveButton.addEventListener('click', async () => {
  if (!selectedPoint || !tilesRenderer) return;
  saveButton.disabled = true;
  try {
    const updated = await fetchJson<DrapePoint>(`/api/drape-points/${selectedPoint.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        editedHeight: Number(editedHeightInput.value),
        status: statusSelect.value,
        note: noteInput.value || null,
      }),
    });
    updatePointMesh(updated);
    selectPoint(updated);
    statusEl.textContent = `Saved point ${updated.id}. Run npm run tracks:export:draped to regenerate the render file.`;
  } finally {
    saveButton.disabled = false;
  }
});

revertButton.addEventListener('click', async () => {
  if (!selectedPoint || !tilesRenderer) return;
  const updated = await fetchJson<DrapePoint>(`/api/drape-points/${selectedPoint.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editedHeight: null, status: 'auto', note: null }),
  });
  updatePointMesh(updated);
  selectPoint(updated);
});

for (const [id, delta] of [['down-1', -1], ['down-025', -0.25], ['up-025', 0.25], ['up-1', 1]] as const) {
  document.getElementById(id)!.addEventListener('click', () => {
    const current = Number(editedHeightInput.value);
    editedHeightInput.value = String((Number.isFinite(current) ? current : 0) + delta);
    statusSelect.value = 'edited';
  });
}

function updatePointMesh(point: DrapePoint): void {
  if (!tilesRenderer) return;
  const mesh = pointMeshes.get(point.id);
  if (!mesh) return;
  mesh.userData.point = point;
  mesh.material = materialFor(point);
  mesh.position.copy(ecefToScene(latLonToEcef(point.lat, point.lon, point.effectiveHeight ?? DEFAULT_HEIGHT), tilesRenderer.group));
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  tilesRenderer?.setResolutionFromRenderer(camera, renderer);
  trackOverlay.setResolution(window.innerWidth, window.innerHeight);
});

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  tilesRenderer?.update();
  renderer.render(scene, camera);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  if (!resp.ok) throw new Error(`${url} ${resp.status}: ${await resp.text()}`);
  return (await resp.json()) as T;
}

function bboxForRun(run: DrapeRunSummary): string {
  const latRadius = run.radiusMetres / 111_320;
  const lonRadius = run.radiusMetres / (111_320 * Math.cos((run.centerLat * Math.PI) / 180));
  return [
    run.centerLon - lonRadius,
    run.centerLat - latRadius,
    run.centerLon + lonRadius,
    run.centerLat + latRadius,
  ].join(',');
}

function formatHeight(value: number | null): string {
  return value == null ? 'n/a' : value.toFixed(2);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}
