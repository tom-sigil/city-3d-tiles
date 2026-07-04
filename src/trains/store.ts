import * as THREE from 'three';
import { saveTrains, loadTrains } from './persist';

export interface HistoryPoint {
  t: number; // ms since epoch
  worldPos: THREE.Vector3; // scene-local world coords
}

export interface TrainTrack {
  history: HistoryPoint[];
  lastEventTs: number;
}

export interface SerializedTrain {
  lastEventTs: number;
  history: number[][]; // [t, x, y, z]
}

const TTL_MS = 30 * 60 * 1000; // 30 min
const MAX_HISTORY = 8;
const SWEEP_INTERVAL_MS = 60_000;

/**
 * Holds per-train history of scene-local positions, persisted to localStorage so
 * the map isn't empty on page reload. Positions are only meaningful while the
 * ReorientationPlugin target city stays the same; if it changes, bump the
 * storage key version (PERSIST_KEY in persist.ts).
 */
export class TrainStore {
  private trains = new Map<string, TrainTrack>();
  private reference;
  private group;
  private persistTimer: number | null = null;

  constructor(reference: { toScene: (stanox: string | undefined, group: THREE.Object3D) => THREE.Vector3 | undefined }, group: THREE.Object3D) {
    this.reference = reference;
    this.group = group;
    const loaded = loadTrains();
    if (loaded) {
      const now = Date.now();
      for (const [id, t] of loaded) {
        if (now - t.lastEventTs > TTL_MS) continue;
        this.trains.set(id, t);
      }
      console.log(`[trains] hydrated ${this.trains.size} trains from localStorage`);
    }
    window.setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
  }

  onMovement(msg: {
    train_id: string;
    loc_stanox: string;
    actual_timestamp: number;
    train_terminated?: string;
  }): void {
    // Drop trains that have terminated at this location.
    if (msg.train_terminated === 'true') {
      if (this.trains.delete(msg.train_id)) this.schedulePersist();
      return;
    }
    const pos = this.reference.toScene(msg.loc_stanox, this.group);
    if (!pos) return;
    let track = this.trains.get(msg.train_id);
    if (!track) {
      track = { history: [], lastEventTs: 0 };
      this.trains.set(msg.train_id, track);
    }
    const t = msg.actual_timestamp || Date.now();
    // Avoid duplicate/zero-length duplicate points.
    const last = track.history[track.history.length - 1];
    if (!last || last.t !== t) {
      track.history.push({ t, worldPos: pos.clone() });
      if (track.history.length > MAX_HISTORY) track.history.shift();
    }
    track.lastEventTs = t;
    this.schedulePersist();
  }

  forEach(cb: (id: string, track: TrainTrack) => void): void {
    this.trains.forEach((t, id) => cb(id, t));
  }

  get size(): number {
    return this.trains.size;
  }

  private sweep() {
    const cutoff = Date.now() - TTL_MS;
    let removed = 0;
    for (const [id, t] of this.trains) {
      if (t.lastEventTs < cutoff) {
        this.trains.delete(id);
        removed++;
      }
    }
    if (removed) {
      console.log(`[trains] swept ${removed} stale trains (${this.trains.size} remain)`);
      this.schedulePersist();
    }
  }

  private schedulePersist() {
    if (this.persistTimer != null) return;
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      saveTrains(this.trains);
    }, 2000);
  }
}
