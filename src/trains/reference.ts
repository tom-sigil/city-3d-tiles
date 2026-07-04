import * as THREE from 'three';
import { latLonToEcef, ecefToScene } from './latLongToEcef';

export interface LatLon {
  lat: number;
  lon: number;
}

/**
 * STANOX -> {lat, lon} reference map. Populated from the proxy on connect.
 */
export class ReferenceMap {
  private map = new Map<string, LatLon>();
  /** Resolves once the first `ref` frame arrives from the proxy. */
  readonly ready: Promise<void>;
  private resolveReady!: () => void;

  constructor() {
    this.ready = new Promise((res) => (this.resolveReady = res));
  }

  /** Bulk-replace the map from a `ref` frame's `data` object. */
  load(data: Record<string, LatLon>): void {
    this.map.clear();
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v.lat === 'number' && typeof v.lon === 'number') {
        this.map.set(k, { lat: v.lat, lon: v.lon });
      }
    }
    this.resolveReady();
  }

  get size(): number {
    return this.map.size;
  }

  lookup(stanox: string | undefined): LatLon | undefined {
    if (!stanox) return undefined;
    return this.map.get(stanox);
  }

  /**
   * Look up a STANOX and convert to scene-local world coords via the
   * tilesRenderer.group matrix. Returns undefined if STANOX unknown.
   */
  toScene(
    stanox: string | undefined,
    group: THREE.Object3D,
  ): THREE.Vector3 | undefined {
    const ll = this.lookup(stanox);
    if (!ll) return undefined;
    const ecef = latLonToEcef(ll.lat, ll.lon);
    return ecefToScene(ecef, group);
  }
}
