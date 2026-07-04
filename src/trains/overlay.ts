import * as THREE from 'three';
import type { TrainStore } from './store';
import { interpolate } from './interpolate';

const ICON_HEIGHT = 40; // metres above the train's position
const POOL_CAP = 256;

const _frustum = new THREE.Frustum();
const _projScreen = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _camPos = new THREE.Vector3();

/**
 * Renders train icons as Three.js sprite billboards positioned above each
 * train's interpolated position. Sprites are pooled and only those inside the
 * camera frustum are made visible. Stale trains are tinted.
 */
export class TrainOverlay {
  readonly group: THREE.Group;
  private sprites: THREE.Sprite[] = [];
  private inUse = 0;
  private freshTexture: THREE.Texture;
  private staleTexture: THREE.Texture;

  constructor() {
    this.group = new THREE.Group();
    this.group.name = 'train-overlay';
    this.freshTexture = makeIconTexture('#ffd166');
    this.staleTexture = makeIconTexture('#7a7f8c');
  }

  private acquire(): THREE.Sprite {
    if (this.inUse < this.sprites.length) {
      return this.sprites[this.inUse++];
    }
    const mat = new THREE.SpriteMaterial({
      map: this.freshTexture,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.visible = false;
    this.group.add(sprite);
    this.sprites.push(sprite);
    this.inUse++;
    return sprite;
  }

  update(camera: THREE.Camera, store: TrainStore, nowMs: number): void {
    // Reset pool usage.
    this.inUse = 0;

    _camPos.setFromMatrixPosition(camera.matrixWorld);
    _projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);

    store.forEach((_id, track) => {
      const r = interpolate(track, nowMs);
      if (!r) return;
      _pos.copy(r.pos);
      _pos.y += ICON_HEIGHT;
      // Frustum cull with a small margin around the icon (icon height added
      // before the test covers the vertical offset).
      if (!_frustum.containsPoint(_pos)) return;

      const sprite = this.acquire();
      sprite.position.copy(_pos);
      // Scale to a roughly constant apparent size, growing slightly with
      // distance so distant trains remain visible.
      const dist = _camPos.distanceTo(_pos);
      const s = THREE.MathUtils.clamp(dist * 0.04, 12, 120);
      sprite.scale.set(s, s, 1);
      const mat = sprite.material as THREE.SpriteMaterial;
      mat.map = r.stale ? this.staleTexture : this.freshTexture;
      mat.needsUpdate = true;
      mat.opacity = r.stale ? 0.55 : 1.0;
      sprite.visible = true;
    });

    // Hide any sprites beyond the current in-use count.
    for (let i = this.inUse; i < this.sprites.length; i++) {
      this.sprites[i].visible = false;
    }

    // If we exceeded the pool cap, drop excess hidden sprites from the back.
    if (this.sprites.length > POOL_CAP) {
      for (let i = POOL_CAP; i < this.sprites.length; i++) {
        const s = this.sprites[i];
        this.group.remove(s);
        (s.material as THREE.SpriteMaterial).dispose();
      }
      this.sprites.length = POOL_CAP;
      if (this.inUse > POOL_CAP) this.inUse = POOL_CAP;
    }
  }

  get visibleCount(): number {
    return this.inUse;
  }
}

function makeIconTexture(color: string): THREE.Texture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);
  // Marker pin: circle + triangle stem.
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(size / 2, size * 0.4, size * 0.28, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(size * 0.35, size * 0.58);
  ctx.lineTo(size * 0.65, size * 0.58);
  ctx.lineTo(size * 0.5, size * 0.9);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}
