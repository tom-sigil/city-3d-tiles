import * as THREE from 'three';
import type { TrainTrack } from './store';

export interface InterpResult {
  pos: THREE.Vector3;
  stale: boolean;
}

const CLAMP_FRAC = 3; // extrapolate at most 3x the last segment's duration
const STALE_MS = 3 * 60 * 1000; // freeze after 3 min with no update

const _out = new THREE.Vector3();
const _dir = new THREE.Vector3();

/**
 * Estimate the train's current scene-local position from its history.
 * - 0 points: returns null (skip).
 * - 1 point: that point.
 * - >=2 points: linear extrapolation from the last segment, clamped to
 *   CLAMP_FRAC; once `now - t1` exceeds STALE_MS the train freezes at p1 and
 *   is flagged stale (overlay dims/tints it).
 */
export function interpolate(
  track: TrainTrack,
  nowMs: number,
): InterpResult | null {
  const h = track.history;
  if (h.length === 0) return null;
  if (h.length === 1) {
    return { pos: h[0].worldPos.clone(), stale: nowMs - h[0].t > STALE_MS };
  }

  const p0 = h[h.length - 2].worldPos;
  const t0 = h[h.length - 2].t;
  const p1 = h[h.length - 1].worldPos;
  const t1 = h[h.length - 1].t;

  _dir.copy(p1).sub(p0);
  const dt = Math.max(t1 - t0, 1); // avoid div-by-zero
  const elapsed = nowMs - t1;
  let frac = elapsed / dt;
  if (frac < 0) frac = 0;
  if (frac > CLAMP_FRAC) frac = CLAMP_FRAC;

  const stale = elapsed > STALE_MS;
  if (stale) {
    _out.copy(p1);
  } else {
    _out.copy(p1).addScaledVector(_dir, frac);
  }
  return { pos: _out.clone(), stale };
}
