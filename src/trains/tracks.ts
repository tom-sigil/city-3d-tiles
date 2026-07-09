import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { TrackDraper, type DrapedPoint } from './draping';
import { latLonToEcef, ecefToScene } from './latLongToEcef';

const TRACK_HEIGHT = 5; // metres above the layer's base height
const LINE_WIDTH_PX = 4;
const TRACK_RENDER_ORDER = 10;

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

interface TrackSegment {
  start: DrapedPoint;
  end: DrapedPoint;
  colour: THREE.Color;
}

interface TrackStats {
  queued: number;
  draped: number;
  precomputed: number;
  points: number;
  segments: number;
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
  private points: DrapedPoint[] = [];
  private segments: TrackSegment[] = [];
  private draper = new TrackDraper(this.points);
  private precomputedPointCount = 0;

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
    const pointCache = new Map<string, DrapedPoint>();

    const getPoint = (coord: number[]) => {
      const lon = coord[0];
      const lat = coord[1];
      const height = coord[2];
      const hasPrecomputedHeight = Number.isFinite(height);
      const key = `${lon.toFixed(7)},${lat.toFixed(7)}`;
      let point = pointCache.get(key);
      if (!point) {
        const pos = ecefToScene(
          latLonToEcef(lat, lon, hasPrecomputedHeight ? height : baseHeight + TRACK_HEIGHT),
          tilesGroup,
        );
        point = {
          approx: pos,
          draped: hasPrecomputedHeight ? pos.clone() : null,
          queued: false,
        };
        pointCache.set(key, point);
        this.points.push(point);
        if (hasPrecomputedHeight) {
          this.precomputedPointCount++;
        } else {
          this.draper.queuePoint(point);
        }
      } else if (hasPrecomputedHeight && !point.draped) {
        point.approx.copy(ecefToScene(latLonToEcef(lat, lon, height), tilesGroup));
        point.draped = point.approx.clone();
        point.queued = false;
        this.precomputedPointCount++;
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
            start: getPoint(coords[i]),
            end: getPoint(coords[i + 1]),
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
    if (!this.lineSegments) return;
    this.draper.update(tilesGroup, camera, () => this.rebuildGeometry(), budgetMs, nowMs);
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
    this.draper = new TrackDraper(this.points);
    this.precomputedPointCount = 0;
  }

  setResolution(width: number, height: number): void {
    this.material?.resolution.set(width, height);
  }

  get drapeStats(): TrackStats {
    let draped = 0;
    for (const point of this.points) {
      if (point.draped) draped++;
    }

    return {
      queued: this.draper.queuedCount,
      draped,
      precomputed: this.precomputedPointCount,
      points: this.points.length,
      segments: this.segments.length,
    };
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
