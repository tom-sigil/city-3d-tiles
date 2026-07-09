import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import {
  GoogleCloudAuthPlugin,
  ReorientationPlugin,
} from '3d-tiles-renderer/plugins';

declare global {
  interface Window {
    __tilesRenderer: typeof tilesRenderer;
    __THREE: typeof THREE;
  }
}

const GOOGLE_API_KEY = import.meta.env.VITE_GOOGLE_API_KEY as string | undefined;
const TILESET_URL = 'https://tile.googleapis.com/v1/3dtiles/root.json';

// City to frame at the origin. Edit as needed (values in DEGREES).
const CITY_DEG = { lat: 53.421212, lon: -2.325133, height: 50 }; // M33 7SG (Sale)
const CITY = {
  lat: (CITY_DEG.lat * Math.PI) / 180,
  lon: (CITY_DEG.lon * Math.PI) / 180,
  height: CITY_DEG.height,
};

const app = document.getElementById('app')!;
const tileStats = document.getElementById('tile-stats')!;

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

// ---- 3D Tiles --------------------------------------------------------------
const tilesRenderer = new TilesRenderer(TILESET_URL);

if (GOOGLE_API_KEY) {
  tilesRenderer.registerPlugin(
    new GoogleCloudAuthPlugin({
      apiToken: GOOGLE_API_KEY,
      useRecommendedSettings: true,
      autoRefreshToken: true,
    }),
  );
} else {
  console.warn(
    'VITE_GOOGLE_API_KEY is not set. Requests to tile.googleapis.com will 403. ' +
      'See .env.example.',
  );
}

// Reorient the ECEF tileset so the chosen city sits at the origin with +Y up.
tilesRenderer.registerPlugin(
  new ReorientationPlugin({ lat: CITY.lat, lon: CITY.lon, height: CITY.height, recenter: true }),
);

tilesRenderer.setCamera(camera);
tilesRenderer.setResolutionFromRenderer(camera, renderer);
scene.add(tilesRenderer.group);
window.__tilesRenderer = tilesRenderer;
window.__THREE = THREE;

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

renderer.domElement.addEventListener('dblclick', (e) => {
  e.preventDefault();

  const rect = renderer.domElement.getBoundingClientRect();
  clickNdc.set(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -(((e.clientY - rect.top) / rect.height) * 2 - 1),
  );
  clickRaycaster.setFromCamera(clickNdc, camera);

  const [hit] = clickRaycaster.intersectObject(tilesRenderer.group, true);
  if (!hit) return;

  targetDelta.subVectors(hit.point, controls.target);
  camera.position.add(targetDelta);
  controls.target.copy(hit.point);
  controls.update();
});

// ---- Realtime trains overlay ------------------------------------------------
import { ReferenceMap } from './trains/reference';
import { FeedClient } from './trains/feed';
import { TrainStore } from './trains/store';
import { TrainOverlay } from './trains/overlay';
import { TrackOverlay } from './trains/tracks';

const trackOverlay = new TrackOverlay();
scene.add(trackOverlay.group);

const trainRef = new ReferenceMap();
const trainStore = new TrainStore(trainRef, tilesRenderer.group);
const trainOverlay = new TrainOverlay();
scene.add(trainOverlay.group);

// Load track centre lines once the tiles group matrix is ready.
trackOverlay.load('/tracks.geojson', tilesRenderer.group).catch((e) => {
  console.warn('[tracks] failed to load', e);
});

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
  // Ignore key repeats so held keys stay true via the map.
  keys[e.code] = true;
  if (['KeyW', 'KeyA', 'KeyS', 'KeyD'].includes(e.code)) e.preventDefault();
});
window.addEventListener('keyup', (e) => {
  keys[e.code] = false;
});
window.addEventListener('blur', () => {
  for (const k of Object.keys(keys)) keys[k] = false;
});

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

// ---- Resize ----------------------------------------------------------------
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  tilesRenderer.setResolutionFromRenderer(camera, renderer);
});

// ---- Loop -------------------------------------------------------------------
let framed = false;
function animate() {
  requestAnimationFrame(animate);
  updateWASD(clock.getDelta());
  controls.update();
  tilesRenderer.update();
  if (!framed && tilesRenderer.root) {
    framed = frameOnce();
  }
  trainOverlay.update(camera, trainStore, performance.now());
  if (trainCountEl) trainCountEl.textContent = `${trainStore.size} tracked / ${trainOverlay.visibleCount} visible`;
  renderer.render(scene, camera);
  tileStats.textContent = `${tilesRenderer.visibleTiles.size} visible / ${tilesRenderer.activeTiles.size} active`;
}
animate();
