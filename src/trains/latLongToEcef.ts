import * as THREE from 'three';

// WGS84 ellipsoid constants.
const A = 6378137.0; // semi-major axis (m)
const F = 1 / 298.257223563; // flattening
const B = A * (1 - F); // semi-minor axis
const E2 = 1 - (B * B) / (A * A); // first eccentricity squared

/**
 * Convert WGS84 lat/lon/height (degrees, metres) to ECEF metres.
 * Returns a fresh Vector3.
 */
export function latLonToEcef(
  latDeg: number,
  lonDeg: number,
  height = 0,
): THREE.Vector3 {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const N = A / Math.sqrt(1 - E2 * sinLat * sinLat);
  const x = (N + height) * cosLat * cosLon;
  const y = (N + height) * cosLat * sinLon;
  const z = (B * B / A / A) * N * sinLat + height * sinLat;
  return new THREE.Vector3(x, y, z);
}

/**
 * Transform an ECEF point into the scene's local frame using the
 * tilesRenderer.group world matrix (which the ReorientationPlugin sets up so
 * the chosen city sits at the origin with +Y up). Returns a fresh Vector3.
 */
export function ecefToScene(
  ecef: THREE.Vector3,
  group: THREE.Object3D,
): THREE.Vector3 {
  return group.localToWorld(ecef.clone());
}

export interface LatLonHeight {
  lat: number;
  lon: number;
  height: number;
}

/** Transform a scene-local world position back into ECEF metres. */
export function sceneToEcef(
  scenePoint: THREE.Vector3,
  group: THREE.Object3D,
): THREE.Vector3 {
  return group.worldToLocal(scenePoint.clone());
}

/** Convert ECEF metres to WGS84 lat/lon/height (degrees, metres). */
export function ecefToLatLonHeight(ecef: THREE.Vector3): LatLonHeight {
  const ep2 = (A * A - B * B) / (B * B);
  const p = Math.hypot(ecef.x, ecef.y);
  const theta = Math.atan2(ecef.z * A, p * B);
  const sinTheta = Math.sin(theta);
  const cosTheta = Math.cos(theta);
  const lat = Math.atan2(
    ecef.z + ep2 * B * sinTheta ** 3,
    p - E2 * A * cosTheta ** 3,
  );
  const lon = Math.atan2(ecef.y, ecef.x);
  const sinLat = Math.sin(lat);
  const N = A / Math.sqrt(1 - E2 * sinLat * sinLat);
  const height = p / Math.cos(lat) - N;

  return {
    lat: (lat * 180) / Math.PI,
    lon: (lon * 180) / Math.PI,
    height,
  };
}
