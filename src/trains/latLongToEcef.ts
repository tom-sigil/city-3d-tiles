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
