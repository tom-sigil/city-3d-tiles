import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { latLonToEcef, ecefToScene } from './latLongToEcef';

const TRACK_HEIGHT = 5; // metres above the layer's base height
const LINE_WIDTH_PX = 4;
const TRACK_RENDER_ORDER = 10;
const DRAPE_RAY_HEIGHT = 250;
const DRAPE_RAY_FAR = DRAPE_RAY_HEIGHT * 2;
const DRAPE_SURFACE_OFFSET = 2;
const DRAPE_MAX_HEIGHT_DELTA = 120;
const DRAPE_RETRY_INTERVAL_MS = 2000;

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
  properties: { elr?: string; track_id?: string };
}

interface GeoJSONCollection {
  type: 'FeatureCollection';
  features: GeoJSONFeature[];
}

interface TrackPoint {
  approx: THREE.Vector3;
  draped: THREE.Vector3 | null;
  queued: boolean;
}

interface TrackSegment {
  start: TrackPoint;
  end: TrackPoint;
  colour: THREE.Color;
}

/**
 * Loads track centre line GeoJSON and renders the lines as Three.js
 * LineSegments positioned in the scene's local frame (ECEF → reoriented).
 * Lines are coloured by ELR for visual distinction.
 */
export class TrackOverlay {
  readonly group: THREE.Group;
  private lineSegments: LineSegments2 | null = null;
  private material: LineMaterial | null = null;
  private points: TrackPoint[] = [];
  private segments: TrackSegment[] = [];
  private drapeQueue: TrackPoint[] = [];
  private lastDrapeRetryMs = 0;
  private raycaster = new THREE.Raycaster();
  private up = new THREE.Vector3(0, 1, 0);
  private down = new THREE.Vector3(0, -1, 0);
  private rayOrigin = new THREE.Vector3();
  private projected = new THREE.Vector3();

  constructor() {
    this.group = new THREE.Group();
    this.group.name = 'track-overlay';
  }

  async load(url: string, tilesGroup: THREE.Object3D, baseHeight = 0): Promise<void> {
    this.dispose();

    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`tracks fetch ${resp.status}`);
    const geojson = (await resp.json()) as GeoJSONCollection;

    const palette = makePalette();
    const colourCache = new Map<string, THREE.Color>();
    const pointCache = new Map<string, TrackPoint>();

    const getPoint = (lon: number, lat: number) => {
      const key = `${lon.toFixed(7)},${lat.toFixed(7)}`;
      let point = pointCache.get(key);
      if (!point) {
        point = {
          approx: ecefToScene(latLonToEcef(lat, lon, baseHeight + TRACK_HEIGHT), tilesGroup),
          draped: null,
          queued: true,
        };
        pointCache.set(key, point);
        this.points.push(point);
        this.drapeQueue.push(point);
      }
      return point;
    };

    for (const feature of geojson.features) {
      const lines = getLineStrings(feature.geometry);

      const elr = feature.properties.elr || '?';
      let col = colourCache.get(elr);
      if (!col) {
        col = palette[colourCache.size % palette.length];
        colourCache.set(elr, col);
      }

      for (const coords of lines) {
        if (coords.length < 2) continue;

        for (let i = 0; i < coords.length - 1; i++) {
          this.segments.push({
            start: getPoint(coords[i][0], coords[i][1]),
            end: getPoint(coords[i + 1][0], coords[i + 1][1]),
            colour: col,
          });
        }
      }
    }

    const mat = new LineMaterial({
      vertexColors: true,
      linewidth: LINE_WIDTH_PX,
      transparent: true,
      opacity: 0.95,
      depthTest: true,
      depthWrite: false,
    });
    mat.resolution.set(window.innerWidth, window.innerHeight);

    this.lineSegments = new LineSegments2(this.buildGeometry(), mat);
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = TRACK_RENDER_ORDER;
    this.material = mat;
    this.group.add(this.lineSegments);

    console.log(
      `[tracks] loaded ${geojson.features.length} features, ${this.segments.length} line segments, ${pointCache.size} drape points`,
    );
  }

  updateDraping(
    tilesGroup: THREE.Object3D,
    camera: THREE.Camera,
    budgetMs = 4,
    nowMs = performance.now(),
  ): void {
    if (!this.lineSegments || !tilesGroup.visible) return;

    if (this.drapeQueue.length === 0 && nowMs - this.lastDrapeRetryMs >= DRAPE_RETRY_INTERVAL_MS) {
      this.lastDrapeRetryMs = nowMs;
      this.requeueVisibleUndrapedPoints(camera);
    }

    if (this.drapeQueue.length === 0) return;

    const startMs = performance.now();
    let changed = false;

    while (this.drapeQueue.length > 0 && performance.now() - startMs < budgetMs) {
      const point = this.drapeQueue.pop()!;
      point.queued = false;

      const draped = this.drapePoint(point.approx, tilesGroup);
      if (draped) {
        point.draped = draped;
        changed = true;
      }
    }

    if (changed) this.rebuildGeometry();
  }

  dispose(): void {
    if (this.lineSegments) {
      this.lineSegments.geometry.dispose();
      this.material?.dispose();
      this.group.remove(this.lineSegments);
      this.lineSegments = null;
      this.material = null;
    }
    this.points = [];
    this.segments = [];
    this.drapeQueue = [];
    this.lastDrapeRetryMs = 0;
  }

  setResolution(width: number, height: number): void {
    this.material?.resolution.set(width, height);
  }

  get drapeStats(): { queued: number; draped: number; points: number; segments: number } {
    let draped = 0;
    for (const point of this.points) {
      if (point.draped) draped++;
    }

    return {
      queued: this.drapeQueue.length,
      draped,
      points: this.points.length,
      segments: this.segments.length,
    };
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
        this.drapeQueue.push(point);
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

  private rebuildGeometry(): void {
    if (!this.lineSegments) return;
    this.lineSegments.geometry.dispose();
    this.lineSegments.geometry = this.buildGeometry();
  }

  private buildGeometry(): LineSegmentsGeometry {
    const positions: number[] = [];
    const colours: number[] = [];

    for (const segment of this.segments) {
      const p0 = segment.start.draped ?? segment.start.approx;
      const p1 = segment.end.draped ?? segment.end.approx;
      const col = segment.colour;

      positions.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
      colours.push(col.r, col.g, col.b, col.r, col.g, col.b);
    }

    const geo = new LineSegmentsGeometry();
    geo.setPositions(positions);
    geo.setColors(colours);
    return geo;
  }
}

function getLineStrings(geometry: GeoJSONLineString | GeoJSONMultiLineString): number[][][] {
  if (geometry.type === 'LineString') return [geometry.coordinates];
  return geometry.coordinates;
}

function makePalette(): THREE.Color[] {
  const hues = [0, 30, 60, 120, 180, 210, 260, 300, 330];
  return hues.map((h) => new THREE.Color().setHSL(h / 360, 0.7, 0.6));
}
