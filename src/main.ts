import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import {
  ReorientationPlugin,
} from '3d-tiles-renderer/plugins';

declare global {
  interface Window {
    __tilesRenderer: typeof tilesRenderer;
    __THREE: typeof THREE;
  }
}

const TILE_CACHE_ONLY_STORAGE_KEY = 'city-3d-tiles.tileCacheOnly.v1';
const TILE_CACHE_HOLD_STORAGE_KEY = 'city-3d-tiles.tileCacheHold.v1';
const TILESET_URL = '/api/google-tiles/root.json';

// City to frame at the origin. Edit as needed (values in DEGREES).
const CITY_DEG = { lat: 53.421212, lon: -2.325133, height: 50 }; // M33 7SG (Sale)
const CITY = {
  lat: (CITY_DEG.lat * Math.PI) / 180,
  lon: (CITY_DEG.lon * Math.PI) / 180,
  height: CITY_DEG.height,
};

const app = document.getElementById('app')!;
const tileStats = document.getElementById('tile-stats')!;
const googleLayerToggle = document.getElementById('google-layer-toggle') as HTMLInputElement;
const trackLayerToggle = document.getElementById('track-layer-toggle') as HTMLInputElement;
const tileCacheOnlyToggle = document.getElementById('tile-cache-only-toggle') as HTMLInputElement;
const tileCacheHoldToggle = document.getElementById('tile-cache-hold-toggle') as HTMLInputElement;
const locationSearchEl = document.getElementById('location-search')!;
const locationSearchInput = document.getElementById('location-search-input') as HTMLInputElement;
const locationResultsEl = document.getElementById('location-results')!;

// ---- Scene -----------------------------------------------------------------
const scene = new THREE.Scene();
scene.background = new THREE.Color('#0b0f1a');

const camera = new THREE.PerspectiveCamera(
  50,
  window.innerWidth / window.innerHeight,
  1,
  20_000,
);
camera.position.set(800, 400, 800);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
app.appendChild(renderer.domElement);

let tileCacheOnly = localStorage.getItem(TILE_CACHE_ONLY_STORAGE_KEY) === '1';
let tileCacheHold = localStorage.getItem(TILE_CACHE_HOLD_STORAGE_KEY) === '1';

// ---- 3D Tiles --------------------------------------------------------------
const tilesRenderer = new TilesRenderer(TILESET_URL);

// Reorient the ECEF tileset so the chosen city sits at the origin with +Y up.
tilesRenderer.registerPlugin(
  new ReorientationPlugin({ lat: CITY.lat, lon: CITY.lon, height: CITY.height, recenter: true }),
);
tilesRenderer.registerPlugin({
  name: 'tile-cache-only-toggle',
  preprocessURL(url: string) {
    if (!tileCacheOnly && !tileCacheHold) return url;

    const parsed = new URL(url, window.location.href);
    if (!parsed.pathname.startsWith('/api/google-tiles')) return url;
    if (tileCacheOnly) {
      parsed.searchParams.set('cacheOnly', '1');
    } else {
      parsed.searchParams.delete('cacheOnly');
    }

    if (tileCacheHold) {
      parsed.searchParams.set('cacheHold', '1');
    } else {
      parsed.searchParams.delete('cacheHold');
    }

    return parsed.toString();
  },
});

tilesRenderer.setCamera(camera);
tilesRenderer.setResolutionFromRenderer(camera, renderer);
scene.add(tilesRenderer.group);
window.__tilesRenderer = tilesRenderer;
window.__THREE = THREE;

tileCacheOnlyToggle.checked = tileCacheOnly;
tileCacheOnlyToggle.addEventListener('change', () => {
  tileCacheOnly = tileCacheOnlyToggle.checked;
  localStorage.setItem(TILE_CACHE_ONLY_STORAGE_KEY, tileCacheOnly ? '1' : '0');
});

tileCacheHoldToggle.checked = tileCacheHold;
tileCacheHoldToggle.addEventListener('change', () => {
  tileCacheHold = tileCacheHoldToggle.checked;
  localStorage.setItem(TILE_CACHE_HOLD_STORAGE_KEY, tileCacheHold ? '1' : '0');
});

googleLayerToggle.addEventListener('change', () => {
  cancelDoubleClickAnimation();
  tilesRenderer.group.visible = googleLayerToggle.checked;
});

// Surface tile load errors in the console so they aren't swallowed silently.
tilesRenderer.addEventListener('load-error', (e) => {
  console.error('[tiles] load-error', e.url, e.error);
});

// ---- Controls --------------------------------------------------------------
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.49;

const clickRaycaster = new THREE.Raycaster();
const clickNdc = new THREE.Vector2();
const targetDelta = new THREE.Vector3();
const animationCameraStart = new THREE.Vector3();
const animationTargetStart = new THREE.Vector3();
const animationCameraEnd = new THREE.Vector3();
const animationTargetEnd = new THREE.Vector3();
const DOUBLE_CLICK_ANIMATION_MS = 600;
const CAMERA_STATE_STORAGE_KEY = 'city-3d-tiles.cameraState.v1';
const CAMERA_STATE_SAVE_INTERVAL_MS = 500;

let doubleClickAnimationStartMs: number | null = null;
let lastCameraStateSaveMs = 0;

type CameraState = {
  position: [number, number, number];
  quaternion: [number, number, number, number];
  target: [number, number, number];
};

function isNumberArray(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function loadCameraState(): boolean {
  const stored = localStorage.getItem(CAMERA_STATE_STORAGE_KEY);
  if (!stored) return false;

  try {
    const state = JSON.parse(stored) as Partial<CameraState>;
    if (
      !isNumberArray(state.position, 3) ||
      !isNumberArray(state.quaternion, 4) ||
      !isNumberArray(state.target, 3)
    ) {
      return false;
    }

    camera.position.fromArray(state.position);
    camera.quaternion.fromArray(state.quaternion);
    controls.target.fromArray(state.target);
    controls.update();
    return true;
  } catch (e) {
    console.warn('[camera] failed to restore saved state', e);
    return false;
  }
}

function saveCameraState(nowMs: number) {
  if (nowMs - lastCameraStateSaveMs < CAMERA_STATE_SAVE_INTERVAL_MS) return;
  lastCameraStateSaveMs = nowMs;

  const state: CameraState = {
    position: camera.position.toArray(),
    quaternion: camera.quaternion.toArray(),
    target: controls.target.toArray(),
  };

  try {
    localStorage.setItem(CAMERA_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn('[camera] failed to save state', e);
  }
}

function cancelDoubleClickAnimation() {
  doubleClickAnimationStartMs = null;
}

function animateCameraToTarget(target: THREE.Vector3) {
  targetDelta.subVectors(target, controls.target);
  animationCameraStart.copy(camera.position);
  animationTargetStart.copy(controls.target);
  animationCameraEnd.copy(camera.position).add(targetDelta);
  animationTargetEnd.copy(target);
  doubleClickAnimationStartMs = performance.now();
}

function updateDoubleClickAnimation(nowMs: number) {
  if (doubleClickAnimationStartMs == null) return;

  const elapsed = nowMs - doubleClickAnimationStartMs;
  const t = Math.min(elapsed / DOUBLE_CLICK_ANIMATION_MS, 1);
  const eased = 1 - (1 - t) ** 3;

  camera.position.lerpVectors(animationCameraStart, animationCameraEnd, eased);
  controls.target.lerpVectors(animationTargetStart, animationTargetEnd, eased);

  if (t === 1) cancelDoubleClickAnimation();
}

renderer.domElement.addEventListener('dblclick', (e) => {
  e.preventDefault();
  if (!tilesRenderer.group.visible) return;

  const rect = renderer.domElement.getBoundingClientRect();
  clickNdc.set(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -(((e.clientY - rect.top) / rect.height) * 2 - 1),
  );
  clickRaycaster.setFromCamera(clickNdc, camera);

  const [hit] = clickRaycaster.intersectObject(tilesRenderer.group, true);
  if (!hit) return;

  animateCameraToTarget(hit.point);
});

type LocationResult = {
  display_name: string;
  lat: string;
  lon: string;
};

let locationSearchTimer: number | null = null;
let locationSearchAbort: AbortController | null = null;
let locationSearchSeq = 0;

function setLocationResultsVisible(visible: boolean) {
  locationResultsEl.classList.toggle('visible', visible);
}

function renderLocationStatus(message: string) {
  locationResultsEl.replaceChildren();
  const row = document.createElement('div');
  row.className = 'location-result location-result-status';
  row.textContent = message;
  locationResultsEl.appendChild(row);
  setLocationResultsVisible(true);
}

function moveCameraToLatLon(lat: number, lon: number) {
  if (!tilesRenderer.root) {
    renderLocationStatus('Map is still loading');
    return;
  }

  tilesRenderer.group.updateMatrixWorld(true);
  const target = ecefToScene(latLonToEcef(lat, lon, CITY_DEG.height), tilesRenderer.group);
  animateCameraToTarget(target);
  setLocationResultsVisible(false);
}

function renderLocationResults(results: LocationResult[]) {
  locationResultsEl.replaceChildren();

  if (results.length === 0) {
    renderLocationStatus('No results found');
    return;
  }

  for (const result of results) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'location-result';
    row.setAttribute('role', 'option');
    row.textContent = result.display_name;
    row.addEventListener('click', () => {
      const lat = Number(result.lat);
      const lon = Number(result.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

      locationSearchInput.value = result.display_name;
      moveCameraToLatLon(lat, lon);
    });
    locationResultsEl.appendChild(row);
  }

  setLocationResultsVisible(true);
}

async function searchLocations(query: string, seq: number) {
  locationSearchAbort?.abort();
  locationSearchAbort = new AbortController();
  renderLocationStatus('Searching...');

  try {
    const params = new URLSearchParams({
      format: 'jsonv2',
      countrycodes: 'gb',
      limit: '6',
      q: query,
    });
    const resp = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
      signal: locationSearchAbort.signal,
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) throw new Error(`location search ${resp.status}`);

    const results = (await resp.json()) as LocationResult[];
    if (seq !== locationSearchSeq) return;
    renderLocationResults(results);
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return;
    console.warn('[location] search failed', e);
    if (seq === locationSearchSeq) renderLocationStatus('Search failed');
  }
}

locationSearchEl.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') setLocationResultsVisible(false);
});
locationSearchEl.addEventListener('pointerdown', (e) => e.stopPropagation());
locationSearchEl.addEventListener('wheel', (e) => e.stopPropagation());

locationSearchInput.addEventListener('input', () => {
  const query = locationSearchInput.value.trim();
  locationSearchSeq++;

  if (locationSearchTimer != null) {
    window.clearTimeout(locationSearchTimer);
    locationSearchTimer = null;
  }

  if (query.length < 3) {
    locationSearchAbort?.abort();
    locationResultsEl.replaceChildren();
    setLocationResultsVisible(false);
    return;
  }

  const seq = locationSearchSeq;
  locationSearchTimer = window.setTimeout(() => {
    locationSearchTimer = null;
    void searchLocations(query, seq);
  }, 300);
});

document.addEventListener('pointerdown', (e) => {
  if (!locationSearchEl.contains(e.target as Node)) setLocationResultsVisible(false);
});

// ---- Realtime trains overlay ------------------------------------------------
import { ReferenceMap } from './trains/reference';
import { FeedClient } from './trains/feed';
import { TrainStore } from './trains/store';
import { TrainOverlay } from './trains/overlay';
import { TrackOverlay } from './trains/tracks';
import { latLonToEcef, ecefToScene } from './trains/latLongToEcef';

const trackOverlay = new TrackOverlay();
scene.add(trackOverlay.group);

trackLayerToggle.addEventListener('change', () => {
  cancelDoubleClickAnimation();
  trackOverlay.group.visible = trackLayerToggle.checked;
});

const trainRef = new ReferenceMap();
const trainStore = new TrainStore(trainRef, tilesRenderer.group);
const trainOverlay = new TrainOverlay();
scene.add(trainOverlay.group);

let trackLoadStarted = false;

function loadTracksOnce() {
  if (trackLoadStarted || !tilesRenderer.root) return;
  trackLoadStarted = true;
  tilesRenderer.group.updateMatrixWorld(true);

  loadTrackLayer().catch((e) => {
    console.warn('[tracks] failed to load', e);
  });
}

async function loadTrackLayer() {
  try {
    await trackOverlay.load('/tracks-draped.geojson', tilesRenderer.group, CITY_DEG.height);
    console.log('[tracks] using precomputed draped track layer', trackOverlay.drapeStats);
  } catch (e) {
    console.warn('[tracks] precomputed draped layer unavailable; falling back to raw tracks', e);
    await trackOverlay.load('/tracks.geojson', tilesRenderer.group, CITY_DEG.height);
  }
}

const feedStatusEl = document.getElementById('feed-status');
const trainCountEl = document.getElementById('train-count');

const feed = new FeedClient({
  reference: trainRef,
  onMovement: (msg) => trainStore.onMovement(msg),
  onStatus: (status, extra) => {
    if (feedStatusEl) feedStatusEl.textContent = status;
    if (extra?.refSize != null && trainCountEl) {
      trainCountEl.textContent = `${trainStore.size} tracked`;
    }
  },
});
feed.start();

// After ReorientationPlugin(recenter:true) the chosen city sits at the world
// origin (0,0,0). The tileset is the whole Earth, so getBoundingSphere returns
// Earth's radius (~13M m) — useless for framing a city. Instead, frame at city
// scale around the origin and let the user zoom from there.
const CITY_VIEW_RADIUS = 1000; // metres — a typical city spans a few km
const frameOnce = () => {
  if (!tilesRenderer.root) return false;
  controls.target.set(0, 0, 0);
  camera.position
    .set(1, 0.6, 1)
    .normalize()
    .multiplyScalar(CITY_VIEW_RADIUS);
  camera.near = 1;
  camera.far = CITY_VIEW_RADIUS * 50;
  camera.updateProjectionMatrix();
  controls.minDistance = 10;
  controls.maxDistance = CITY_VIEW_RADIUS * 10;
  controls.update();
  console.log('[frame] city-scale around origin', {
    camPos: camera.position.toArray(),
    target: controls.target.toArray(),
  });
  return true;
};

// ---- WASD movement over the terrain ----------------------------------------
// Pans camera + orbit target together across the horizontal plane so the
// orbit relationship is preserved. W/S = forward/back along the camera's view
// direction (flattened to horizontal); A/D = strafe left/right.
// Shift = 3x faster. Movement is applied per-frame using delta time.
const keys: Record<string, boolean> = {};
window.addEventListener('keydown', (e) => {
  cancelDoubleClickAnimation();
  // Ignore key repeats so held keys stay true via the map.
  keys[e.code] = true;
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD'].includes(e.code)) e.preventDefault();
});
window.addEventListener('keyup', (e) => {
  keys[e.code] = false;
});
window.addEventListener('blur', () => {
  for (const k of Object.keys(keys)) keys[k] = false;
  cancelDoubleClickAnimation();
});

renderer.domElement.addEventListener('pointerdown', cancelDoubleClickAnimation);
renderer.domElement.addEventListener('wheel', cancelDoubleClickAnimation);

const MOVE_SPEED = 200; // metres per second (base)
const tmpForward = new THREE.Vector3();
const tmpRight = new THREE.Vector3();
const tmpDelta = new THREE.Vector3();

function updateWASD(dt: number) {
  let f = 0;
  let s = 0;
  if (keys['KeyW']) f += 1;
  if (keys['KeyS']) f -= 1;
  if (keys['KeyA']) s += 1;
  if (keys['KeyD']) s -= 1;
  if (f === 0 && s === 0) return;

  // Forward = camera look direction, flattened to horizontal plane (y=0).
  camera.getWorldDirection(tmpForward);
  tmpForward.y = 0;
  if (tmpForward.lengthSq() < 1e-6) return;
  tmpForward.normalize();
  // Right = perpendicular to forward, in the horizontal plane.
  tmpRight.set(tmpForward.z, 0, -tmpForward.x);

  const speed = MOVE_SPEED * (keys['ShiftLeft'] || keys['ShiftRight'] ? 3 : 1);
  tmpDelta
    .set(0, 0, 0)
    .addScaledVector(tmpForward, f)
    .addScaledVector(tmpRight, s)
    .multiplyScalar(speed * dt);
  camera.position.add(tmpDelta);
  controls.target.add(tmpDelta);
}

// ---- Lighting --------------------------------------------------------------
const clock = new THREE.Clock();
scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.0));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(1000, 1200, 600);
scene.add(sun);

(window as unknown as { __camera: THREE.Camera }).__camera = camera;
(window as unknown as { __renderer: typeof renderer }).__renderer = renderer;
(window as unknown as { __scene: THREE.Scene }).__scene = scene;
(window as unknown as { __trackOverlay: TrackOverlay }).__trackOverlay = trackOverlay;

// ---- Resize ----------------------------------------------------------------
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  tilesRenderer.setResolutionFromRenderer(camera, renderer);
  trackOverlay.setResolution(window.innerWidth, window.innerHeight);
});

// ---- Loop -------------------------------------------------------------------
let framed = loadCameraState();
function animate() {
  requestAnimationFrame(animate);
  const nowMs = performance.now();
  updateWASD(clock.getDelta());
  updateDoubleClickAnimation(nowMs);
  controls.update();
  tilesRenderer.update();
  loadTracksOnce();
  trackOverlay.updateDraping(tilesRenderer.group, camera, 4, nowMs);
  if (!framed && tilesRenderer.root) {
    framed = frameOnce();
  }
  saveCameraState(nowMs);
  trainOverlay.update(camera, trainStore, nowMs);
  if (trainCountEl) trainCountEl.textContent = `${trainStore.size} tracked / ${trainOverlay.visibleCount} visible`;
  renderer.render(scene, camera);
  tileStats.textContent = `${tilesRenderer.visibleTiles.size} visible / ${tilesRenderer.activeTiles.size} active`;
}
animate();
