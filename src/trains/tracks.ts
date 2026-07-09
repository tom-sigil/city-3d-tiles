import * as THREE from 'three';
import { latLonToEcef, ecefToScene } from './latLongToEcef';

const TRACK_HEIGHT = 5; // metres above terrain
const LINE_WIDTH_WORLD = 6; // apparent width in metres

interface GeoJSONLineString {
  type: 'LineString';
  coordinates: number[][];
}

interface GeoJSONFeature {
  type: 'Feature';
  geometry: GeoJSONLineString;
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
  private lineSegments: THREE.LineSegments | null = null;

  constructor() {
    this.group = new THREE.Group();
    this.group.name = 'track-overlay';
  }

  async load(url: string, tilesGroup: THREE.Object3D): Promise<void> {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`tracks fetch ${resp.status}`);
    const geojson = (await resp.json()) as GeoJSONCollection;

    const positions: number[] = [];
    const colours: number[] = [];
  const palette = makePalette();
  const colourCache = new Map<string, THREE.Color>();

    for (const feature of geojson.features) {
      const coords = feature.geometry.coordinates;
      if (!coords || coords.length < 2) continue;

      const elr = feature.properties.elr || '?';
      let col = colourCache.get(elr);
      if (!col) {
        col = palette[colourCache.size % palette.length];
        colourCache.set(elr, col);
      }

      for (let i = 0; i < coords.length - 1; i++) {
        const p0 = ecefToScene(latLonToEcef(coords[i][1], coords[i][0]), tilesGroup);
        const p1 = ecefToScene(latLonToEcef(coords[i + 1][1], coords[i + 1][0]), tilesGroup);

        positions.push(p0.x, p0.y + TRACK_HEIGHT, p0.z, p1.x, p1.y + TRACK_HEIGHT, p1.z);
        colours.push(col.r, col.g, col.b, col.r, col.g, col.b);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));

    const mat = new THREE.LineBasicMaterial({
      vertexColors: true,
      linewidth: LINE_WIDTH_WORLD,
      transparent: true,
      opacity: 0.85,
      depthTest: true,
      depthWrite: false,
    });

    this.lineSegments = new THREE.LineSegments(geo, mat);
    this.lineSegments.frustumCulled = false;
    this.group.add(this.lineSegments);

    console.log(`[tracks] loaded ${geojson.features.length} segments, ${positions.length / 6} line segments`);
  }

  dispose(): void {
    if (this.lineSegments) {
      this.lineSegments.geometry.dispose();
      (this.lineSegments.material as THREE.Material).dispose();
      this.group.remove(this.lineSegments);
      this.lineSegments = null;
    }
  }
}

function makePalette(): THREE.Color[] {
  const hues = [0, 30, 60, 120, 180, 210, 260, 300, 330];
  return hues.map((h) => new THREE.Color().setHSL(h / 360, 0.7, 0.6));
}
