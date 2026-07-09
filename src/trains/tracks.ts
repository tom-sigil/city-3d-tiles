import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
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

/**
 * Loads track centre line GeoJSON and renders the lines as Three.js
 * LineSegments positioned in the scene's local frame (ECEF → reoriented).
 * Lines are coloured by ELR for visual distinction.
 */
export class TrackOverlay {
  readonly group: THREE.Group;
  private lineSegments: LineSegments2 | null = null;
  private material: LineMaterial | null = null;

  constructor() {
    this.group = new THREE.Group();
    this.group.name = 'track-overlay';
  }

  async load(url: string, tilesGroup: THREE.Object3D, baseHeight = 0): Promise<void> {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`tracks fetch ${resp.status}`);
    const geojson = (await resp.json()) as GeoJSONCollection;

    const positions: number[] = [];
    const colours: number[] = [];
    const palette = makePalette();
    const colourCache = new Map<string, THREE.Color>();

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
          const p0 = ecefToScene(latLonToEcef(coords[i][1], coords[i][0], baseHeight + TRACK_HEIGHT), tilesGroup);
          const p1 = ecefToScene(
            latLonToEcef(coords[i + 1][1], coords[i + 1][0], baseHeight + TRACK_HEIGHT),
            tilesGroup,
          );

          positions.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
          colours.push(col.r, col.g, col.b, col.r, col.g, col.b);
        }
      }
    }

    const geo = new LineSegmentsGeometry();
    geo.setPositions(positions);
    geo.setColors(colours);

    const mat = new LineMaterial({
      vertexColors: true,
      linewidth: LINE_WIDTH_PX,
      transparent: true,
      opacity: 0.95,
      depthTest: true,
      depthWrite: false,
    });
    mat.resolution.set(window.innerWidth, window.innerHeight);

    this.lineSegments = new LineSegments2(geo, mat);
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = TRACK_RENDER_ORDER;
    this.material = mat;
    this.group.add(this.lineSegments);

    console.log(`[tracks] loaded ${geojson.features.length} segments, ${positions.length / 6} line segments`);
  }

  dispose(): void {
    if (this.lineSegments) {
      this.lineSegments.geometry.dispose();
      this.material?.dispose();
      this.group.remove(this.lineSegments);
      this.lineSegments = null;
      this.material = null;
    }
  }

  setResolution(width: number, height: number): void {
    this.material?.resolution.set(width, height);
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
