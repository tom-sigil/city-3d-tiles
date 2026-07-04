import * as THREE from 'three';
import type { TrainTrack } from './store';

// Bump this if the ReorientationPlugin target city changes, so stale persisted
// coordinates (which are scene-local to the previous city) are discarded.
export const PERSIST_KEY = 'city3d.trains.v1';
export const PERSIST_VERSION = 1;

export interface SerializedTrain {
  lastEventTs: number;
  history: number[][]; // [t, x, y, z]
}

interface PersistedShape {
  version: number;
  trains: Record<string, SerializedTrain>;
}

let warnOnce = false;

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    if (!warnOnce) {
      console.warn('[trains] localStorage unavailable; persistence disabled');
      warnOnce = true;
    }
    return null;
  }
}

/** Serialize the store map to localStorage (debounced by the caller). */
export function saveTrains(
  trains: Map<string, TrainTrack>,
): void {
  const ls = safeStorage();
  if (!ls) return;
  const cutoff = Date.now() - 30 * 60 * 1000;
  const obj: PersistedShape = { version: PERSIST_VERSION, trains: {} };
  for (const [id, t] of trains) {
    if (t.lastEventTs < cutoff) continue;
    obj.trains[id] = {
      lastEventTs: t.lastEventTs,
      history: t.history.map((p) => [
        p.t,
        p.worldPos.x,
        p.worldPos.y,
        p.worldPos.z,
      ]),
    };
  }
  try {
    ls.setItem(PERSIST_KEY, JSON.stringify(obj));
  } catch (e) {
    if (!warnOnce) {
      console.warn('[trains] localStorage write failed:', (e as Error).message);
      warnOnce = true;
    }
  }
}

/** Load and rebuild TrainTrack entries from localStorage, or null if absent/invalid. */
export function loadTrains(): Map<string, TrainTrack> | null {
  const ls = safeStorage();
  if (!ls) return null;
  let raw: string | null = null;
  try {
    raw = ls.getItem(PERSIST_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as PersistedShape;
    if (obj.version !== PERSIST_VERSION) return null;
    const map = new Map<string, TrainTrack>();
    for (const [id, t] of Object.entries(obj.trains)) {
      const history = (t.history ?? [])
        .filter((arr) => Array.isArray(arr) && arr.length === 4)
        .map((arr) => ({
          t: arr[0],
          worldPos: new THREE.Vector3(arr[1], arr[2], arr[3]),
        }));
      map.set(id, { lastEventTs: t.lastEventTs, history });
    }
    return map;
  } catch {
    return null;
  }
}
