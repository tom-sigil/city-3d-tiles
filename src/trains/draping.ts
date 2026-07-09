import * as THREE from 'three';

const DRAPE_RAY_HEIGHT = 250;
const DRAPE_RAY_FAR = DRAPE_RAY_HEIGHT * 2;
const DRAPE_SURFACE_OFFSET = 2;
const DRAPE_MAX_HEIGHT_DELTA = 120;
const DRAPE_RETRY_INTERVAL_MS = 2000;

export interface DrapedPoint {
  approx: THREE.Vector3;
  draped: THREE.Vector3 | null;
  queued: boolean;
}

export class TrackDraper {
  private queue: DrapedPoint[] = [];
  private lastRetryMs = 0;
  private raycaster = new THREE.Raycaster();
  private up = new THREE.Vector3(0, 1, 0);
  private down = new THREE.Vector3(0, -1, 0);
  private rayOrigin = new THREE.Vector3();
  private projected = new THREE.Vector3();

  constructor(private points: DrapedPoint[]) {}

  queuePoint(point: DrapedPoint): void {
    if (point.queued || point.draped) return;
    point.queued = true;
    this.queue.push(point);
  }

  clear(): void {
    this.queue = [];
    this.lastRetryMs = 0;
  }

  update(
    tilesGroup: THREE.Object3D,
    camera: THREE.Camera,
    onChanged: () => void,
    budgetMs = 4,
    nowMs = performance.now(),
  ): void {
    if (!tilesGroup.visible) return;

    if (this.queue.length === 0 && nowMs - this.lastRetryMs >= DRAPE_RETRY_INTERVAL_MS) {
      this.lastRetryMs = nowMs;
      this.requeueVisibleUndrapedPoints(camera);
    }

    if (this.queue.length === 0) return;

    const startMs = performance.now();
    let changed = false;

    while (this.queue.length > 0 && performance.now() - startMs < budgetMs) {
      const point = this.queue.pop()!;
      point.queued = false;

      const draped = this.drapePoint(point.approx, tilesGroup);
      if (draped) {
        point.draped = draped;
        changed = true;
      }
    }

    if (changed) onChanged();
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  private requeueVisibleUndrapedPoints(camera: THREE.Camera): void {
    for (const point of this.points) {
      this.projected.copy(point.approx).project(camera);
      const nearView =
        Math.abs(this.projected.x) <= 1.5 &&
        Math.abs(this.projected.y) <= 1.5 &&
        this.projected.z >= -1 &&
        this.projected.z <= 1;

      if (!point.draped && !point.queued && nearView) {
        point.queued = true;
        this.queue.push(point);
      }
    }
  }

  private drapePoint(point: THREE.Vector3, tilesGroup: THREE.Object3D): THREE.Vector3 | null {
    this.rayOrigin.copy(point).addScaledVector(this.up, DRAPE_RAY_HEIGHT);
    this.raycaster.set(this.rayOrigin, this.down);
    this.raycaster.near = 0;
    this.raycaster.far = DRAPE_RAY_FAR;

    const hit = this.raycaster
      .intersectObject(tilesGroup, true)
      .find((candidate) => Math.abs(candidate.point.y - point.y) <= DRAPE_MAX_HEIGHT_DELTA);

    if (!hit) return null;
    return hit.point.clone().addScaledVector(this.up, DRAPE_SURFACE_OFFSET);
  }
}
