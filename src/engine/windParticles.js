/**
 * SoraFlow Earth — 60fps GPU-friendly Streamline Particle Engine
 *
 * Implements earth.nullschool.net-style wind streamlines using a cached
 * screen-space velocity grid, RK2 midpoint advection, destination-in trail
 * fading, and 10 speed-bucketed batched Canvas 2D stroke calls.
 */

const BUCKET_COUNT = 10;
const BUCKET_MAX_SPEEDS = [2.5, 5, 8, 12, 16, 21, 27, 33, 40, Infinity];
const BUCKET_STYLES = [
  'rgba(155, 218, 255, 0.44)',
  'rgba(162, 236, 255, 0.56)',
  'rgba(148, 250, 236, 0.68)',
  'rgba(174, 252, 218, 0.78)',
  'rgba(218, 252, 164, 0.85)',
  'rgba(254, 240, 138, 0.90)',
  'rgba(254, 212, 164, 0.94)',
  'rgba(253, 180, 202, 0.96)',
  'rgba(245, 208, 254, 0.98)',
  'rgba(255, 255, 255, 0.99)',
];
const BUCKET_WIDTHS = [0.95, 1.05, 1.15, 1.25, 1.35, 1.45, 1.55, 1.65, 1.75, 1.85];

const VELOCITY_MULTIPLIER = 3.85;
const MIN_LIFETIME_SEC = 1.35;
const MAX_LIFETIME_SEC = 3.25;
const MAX_FRAME_JUMP_PX = 64;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function makeCameraKey(cam) {
  return (
    `${cam.mode}|${cam.lon.toFixed(4)}|${cam.lat.toFixed(4)}|` +
    `${cam.scaleFactor.toFixed(4)}|${cam.cx.toFixed(2)}|${cam.cy.toFixed(2)}|` +
    `${cam.radius.toFixed(2)}|${cam.width}|${cam.height}`
  );
}

function speedToBucket(speed) {
  for (let i = 0; i < BUCKET_COUNT - 1; i += 1) {
    if (speed < BUCKET_MAX_SPEEDS[i]) return i;
  }
  return BUCKET_COUNT - 1;
}

/**
 * Renders animated wind streamline particles onto #wind-canvas.
 */
export class WindParticleRenderer {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    this.maxParticleCount = Math.max(200, Math.round(options.particleCount ?? 4200));
    this.reducedMotion = Boolean(options.reducedMotion);
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
    this.activeCount = this.reducedMotion
      ? Math.min(this.maxParticleCount, 1800)
      : this.maxParticleCount;

    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.cellSize = 8;
    this.cols = 0;
    this.rows = 0;

    // Camera state snapshot for bounds & wrapping
    this._mode = 'orthographic';
    this._cx = 0;
    this._cy = 0;
    this._radius = 0;
    this._radiusSq = 0;
    this._scaleFactor = 1;
    this._mapMinX = 0;
    this._mapMaxX = 0;
    this._mapMinY = 0;
    this._mapMaxY = 0;
    this._eqFullWorldX = false;
    this._isCanvasClean = true;

    // Projection cache (screen grid -> lon, lat, visible)
    this._projLon = new Float32Array(0);
    this._projLat = new Float32Array(0);
    this._projValid = new Uint8Array(0);
    this._projCacheValid = false;
    this._cachedCamKey = '';

    // Screen-space velocity field grid
    this.gridVx = new Float32Array(0);
    this.gridVy = new Float32Array(0);
    this.gridSpeed = new Float32Array(0);
    this.gridValid = new Uint8Array(0);
    this._validSpawnCells = new Int32Array(0);
    this._validSpawnCount = 0;
    this._hasValidGrid = false;
    this._needsRespawnAll = true;

    // Particle SoA typed arrays
    const n = this.maxParticleCount;
    this._pX = new Float32Array(n);
    this._pY = new Float32Array(n);
    this._pAge = new Float32Array(n);
    this._pMaxAge = new Float32Array(n);

    // Pre-allocated stroke buckets (x1, y1, x2, y2 per segment)
    this._bucketCoords = Array.from({ length: BUCKET_COUNT }, () => new Float32Array(n * 4));
    this._bucketLen = new Int32Array(BUCKET_COUNT);

    this._frameCounter = 0;
    this._tmpGeo = { lon: 0, lat: 0, visible: false };
    this._tmpSample = { u: 0, v: 0, speed: 0, mslp: 1013, temp: 15, precip: 0 };
    this._tmpVel = { vx: 0, vy: 0 };
    this._tmpGridSample = { vx: 0, vy: 0, speed: 0, valid: false };
  }

  /**
   * DPR-aware canvas resize (capped at 2).
   */
  resize(width, height) {
    const fallbackW = typeof window !== 'undefined' ? window.innerWidth : 1;
    const fallbackH = typeof window !== 'undefined' ? window.innerHeight : 1;
    const w = Math.max(1, Math.round(width || this.canvas.clientWidth || fallbackW || 1));
    const h = Math.max(1, Math.round(height || this.canvas.clientHeight || fallbackH || 1));
    const dpr = Math.min(
      2,
      (typeof window !== 'undefined' && window.devicePixelRatio) || 1
    );

    if (this.width === w && this.height === h && this.dpr === dpr) {
      return;
    }

    this.width = w;
    this.height = h;
    this.dpr = dpr;

    const pixelW = Math.round(w * dpr);
    const pixelH = Math.round(h * dpr);
    if (this.canvas.width !== pixelW) this.canvas.width = pixelW;
    if (this.canvas.height !== pixelH) this.canvas.height = pixelH;

    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.invalidateProjectionCache();
    this._hasValidGrid = false;
    this._needsRespawnAll = true;
  }

  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    if (!next) {
      this.clearTrails();
    } else {
      this._needsRespawnAll = true;
    }
  }

  setReducedMotion(reducedMotion) {
    const next = Boolean(reducedMotion);
    if (this.reducedMotion === next) return;
    this.reducedMotion = next;
    this.activeCount = next
      ? Math.min(this.maxParticleCount, 1800)
      : this.maxParticleCount;
    if (this._hasValidGrid) {
      this._seedAges();
    }
  }

  /**
   * Clears cached screen -> (lon, lat, visible) lookup so next rebuild recalculates.
   */
  invalidateProjectionCache() {
    this._projCacheValid = false;
    this._cachedCamKey = '';
  }

  /**
   * Immediately clears all particle trails from the canvas.
   */
  clearTrails() {
    if (!this.ctx) return;
    this.ctx.save();
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.restore();
    this._isCanvasClean = true;
  }

  _ensureGridCapacity(cols, rows) {
    const total = cols * rows;
    this.cols = cols;
    this.rows = rows;

    if (this._projLon.length !== total) {
      this._projLon = new Float32Array(total);
      this._projLat = new Float32Array(total);
      this._projValid = new Uint8Array(total);
      this.gridVx = new Float32Array(total);
      this.gridVy = new Float32Array(total);
      this.gridSpeed = new Float32Array(total);
      this.gridValid = new Uint8Array(total);
      this._validSpawnCells = new Int32Array(total);
    }
  }

  _rebuildProjectionTable(projection, cam) {
    const w = cam.width || this.width || 1;
    const h = cam.height || this.height || 1;
    const step = w * h <= 800_000 ? 6 : 8;
    this.cellSize = step;

    const cols = Math.max(2, Math.ceil(w / step) + 1);
    const rows = Math.max(2, Math.ceil(h / step) + 1);
    this._ensureGridCapacity(cols, rows);

    const lonArr = this._projLon;
    const latArr = this._projLat;
    const validArr = this._projValid;
    const tmp = this._tmpGeo;

    const isOrtho = cam.mode !== 'equirectangular';
    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;

    let idx = 0;
    for (let gy = 0; gy < rows; gy += 1) {
      const py = gy * step;
      for (let gx = 0; gx < cols; gx += 1) {
        const px = gx * step;
        const res = projection.invert(px, py, tmp) || tmp;
        if (res.visible) {
          lonArr[idx] = res.lon;
          latArr[idx] = res.lat;
          validArr[idx] = 1;
          if (!isOrtho) {
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          }
        } else {
          validArr[idx] = 0;
        }
        idx += 1;
      }
    }

    if (!isOrtho && typeof projection.project === 'function') {
      const topRight = projection.project(cam.lon + 179.999, 90);
      const bottomLeft = projection.project(cam.lon - 179.999, -90);
      if (topRight && bottomLeft && Number.isFinite(topRight.x) && Number.isFinite(bottomLeft.x)) {
        this._mapMinX = clamp(bottomLeft.x, 0, w);
        this._mapMaxX = clamp(topRight.x, 0, w);
        this._mapMinY = clamp(topRight.y, 0, h);
        this._mapMaxY = clamp(bottomLeft.y, 0, h);
        this._eqFullWorldX = bottomLeft.x >= -2 && topRight.x <= w + 2;
      } else {
        this._mapMinX = maxX > minX ? clamp(minX, 0, w) : 0;
        this._mapMaxX = maxX > minX ? clamp(maxX, 0, w) : w;
        this._mapMinY = maxY > minY ? clamp(minY, 0, h) : 0;
        this._mapMaxY = maxY > minY ? clamp(maxY, 0, h) : h;
        this._eqFullWorldX = false;
      }
    } else if (!isOrtho) {
      this._mapMinX = maxX > minX ? clamp(minX, 0, w) : 0;
      this._mapMaxX = maxX > minX ? clamp(maxX, 0, w) : w;
      this._mapMinY = maxY > minY ? clamp(minY, 0, h) : 0;
      this._mapMaxY = maxY > minY ? clamp(maxY, 0, h) : h;
      this._eqFullWorldX = false;
    } else {
      this._eqFullWorldX = false;
    }

    this._projCacheValid = true;
    this._cachedCamKey = makeCameraKey(cam);
  }

  /**
   * Builds screen-space velocity lookup grid using cached screen->geo mapping.
   */
  rebuildFieldGrid(projection, fieldProvider, offsetHours, level) {
    if (!projection || !fieldProvider) return;

    const cam = projection.getCamera();
    const w = cam.width || this.width || this.canvas.clientWidth || 1;
    const h = cam.height || this.height || this.canvas.clientHeight || 1;
    if (this.width !== w || this.height !== h) {
      this.resize(w, h);
    }

    const camKey = makeCameraKey(cam);
    if (!this._projCacheValid || this._cachedCamKey !== camKey) {
      this._rebuildProjectionTable(projection, cam);
    }

    const prevMode = this._mode;
    this._mode = cam.mode || 'orthographic';
    this._cx = cam.cx;
    this._cy = cam.cy;
    this._radius = cam.radius;
    this._radiusSq = cam.radius * cam.radius;
    this._scaleFactor = cam.scaleFactor || 1;

    if (prevMode !== this._mode) {
      this._needsRespawnAll = true;
    }

    const lonArr = this._projLon;
    const latArr = this._projLat;
    const projValid = this._projValid;
    const vxArr = this.gridVx;
    const vyArr = this.gridVy;
    const spdArr = this.gridSpeed;
    const gridValid = this.gridValid;
    const spawnCells = this._validSpawnCells;

    const total = projValid.length;
    const cols = this.cols;
    const rows = this.rows;
    const sample = this._tmpSample;
    const vel = this._tmpVel;

    let spawnCount = 0;

    for (let gy = 0; gy < rows; gy += 1) {
      const rowOff = gy * cols;
      const canSpawnRow = gy < rows - 1;
      for (let gx = 0; gx < cols; gx += 1) {
        const idx = rowOff + gx;
        if (projValid[idx] === 0) {
          gridValid[idx] = 0;
          vxArr[idx] = 0;
          vyArr[idx] = 0;
          spdArr[idx] = 0;
          continue;
        }

        const lon = lonArr[idx];
        const lat = latArr[idx];
        fieldProvider.sampleFast(lon, lat, offsetHours, level, sample);
        const pVel = projection.projectWindVelocity(lon, lat, sample.u, sample.v, vel) || vel;

        if (Number.isFinite(pVel.vx) && Number.isFinite(pVel.vy)) {
          vxArr[idx] = pVel.vx;
          vyArr[idx] = pVel.vy;
          spdArr[idx] = Number.isFinite(sample.speed)
            ? sample.speed
            : Math.hypot(sample.u, sample.v);
          gridValid[idx] = 1;

          if (canSpawnRow && gx < cols - 1) {
            spawnCells[spawnCount] = idx;
            spawnCount += 1;
          }
        } else {
          gridValid[idx] = 0;
          vxArr[idx] = 0;
          vyArr[idx] = 0;
          spdArr[idx] = 0;
        }
      }
    }

    // Fallback: include border nodes if viewport is tiny
    if (spawnCount === 0) {
      for (let i = 0; i < total; i += 1) {
        if (gridValid[i] === 1) {
          spawnCells[spawnCount] = i;
          spawnCount += 1;
        }
      }
    }

    this._validSpawnCount = spawnCount;
    this._hasValidGrid = spawnCount > 0;

    if (this._needsRespawnAll && this._hasValidGrid) {
      this._respawnAllParticles();
      this._needsRespawnAll = false;
    } else if (this._hasValidGrid) {
      // Rescue particles that landed outside the globe after camera shift/zoom
      for (let i = 0; i < this.activeCount; i += 1) {
        if (!this._isPointInsideBounds(this._pX[i], this._pY[i])) {
          this._respawnParticle(i, false);
        }
      }
    }
  }

  _isPointInsideBounds(x, y) {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) {
      return false;
    }
    if (this._mode === 'equirectangular') {
      return (
        x >= this._mapMinX &&
        x <= this._mapMaxX &&
        y >= this._mapMinY &&
        y <= this._mapMaxY
      );
    }
    const dx = x - this._cx;
    const dy = y - this._cy;
    return dx * dx + dy * dy <= this._radiusSq;
  }

  _respawnParticle(i, staggerAge) {
    if (this._validSpawnCount <= 0) return false;

    const cellSize = this.cellSize;
    const cols = this.cols;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const pick = (Math.random() * this._validSpawnCount) | 0;
      const cellIdx = this._validSpawnCells[pick];
      const gy = (cellIdx / cols) | 0;
      const gx = cellIdx - gy * cols;

      const x = gx * cellSize + Math.random() * cellSize;
      const y = gy * cellSize + Math.random() * cellSize;

      if (this._isPointInsideBounds(x, y)) {
        this._pX[i] = x;
        this._pY[i] = y;
        const maxAge =
          MIN_LIFETIME_SEC + Math.random() * (MAX_LIFETIME_SEC - MIN_LIFETIME_SEC);
        this._pMaxAge[i] = maxAge;
        this._pAge[i] = staggerAge ? Math.random() * maxAge : 0;
        return true;
      }
    }

    // Exact node center fallback guaranteed valid
    const cellIdx = this._validSpawnCells[(Math.random() * this._validSpawnCount) | 0];
    const gy = (cellIdx / cols) | 0;
    const gx = cellIdx - gy * cols;
    this._pX[i] = clamp(gx * cellSize, 0, this.width - 1);
    this._pY[i] = clamp(gy * cellSize, 0, this.height - 1);
    const maxAge =
      MIN_LIFETIME_SEC + Math.random() * (MAX_LIFETIME_SEC - MIN_LIFETIME_SEC);
    this._pMaxAge[i] = maxAge;
    this._pAge[i] = staggerAge ? Math.random() * maxAge : 0;
    return true;
  }

  _seedAges() {
    for (let i = 0; i < this.maxParticleCount; i += 1) {
      const maxAge =
        MIN_LIFETIME_SEC + Math.random() * (MAX_LIFETIME_SEC - MIN_LIFETIME_SEC);
      this._pMaxAge[i] = maxAge;
      this._pAge[i] = Math.random() * maxAge;
    }
  }

  _respawnAllParticles() {
    for (let i = 0; i < this.maxParticleCount; i += 1) {
      this._respawnParticle(i, true);
    }
  }

  _sampleGrid(x, y, out) {
    if (!this._isPointInsideBounds(x, y)) {
      out.valid = false;
      return false;
    }

    const step = this.cellSize;
    const cols = this.cols;
    const rows = this.rows;
    const fx = x / step;
    const fy = y / step;
    let ix = fx | 0;
    let iy = fy | 0;

    if (ix < 0) ix = 0;
    if (iy < 0) iy = 0;
    if (ix >= cols - 1) ix = cols - 2;
    if (iy >= rows - 1) iy = rows - 2;

    const tx = fx - ix;
    const ty = fy - iy;
    const omx = 1 - tx;
    const omy = 1 - ty;

    const i00 = iy * cols + ix;
    const i10 = i00 + 1;
    const i01 = i00 + cols;
    const i11 = i01 + 1;

    const gv = this.gridValid;
    const v00 = gv[i00];
    const v10 = gv[i10];
    const v01 = gv[i01];
    const v11 = gv[i11];

    const w00 = omx * omy;
    const w10 = tx * omy;
    const w01 = omx * ty;
    const w11 = tx * ty;

    const gvx = this.gridVx;
    const gvy = this.gridVy;
    const gspd = this.gridSpeed;

    if (v00 && v10 && v01 && v11) {
      out.vx = gvx[i00] * w00 + gvx[i10] * w10 + gvx[i01] * w01 + gvx[i11] * w11;
      out.vy = gvy[i00] * w00 + gvy[i10] * w10 + gvy[i01] * w01 + gvy[i11] * w11;
      out.speed = gspd[i00] * w00 + gspd[i10] * w10 + gspd[i01] * w01 + gspd[i11] * w11;
      out.valid = true;
      return true;
    }

    let wSum = 0;
    let vxSum = 0;
    let vySum = 0;
    let spdSum = 0;

    if (v00) {
      wSum += w00;
      vxSum += gvx[i00] * w00;
      vySum += gvy[i00] * w00;
      spdSum += gspd[i00] * w00;
    }
    if (v10) {
      wSum += w10;
      vxSum += gvx[i10] * w10;
      vySum += gvy[i10] * w10;
      spdSum += gspd[i10] * w10;
    }
    if (v01) {
      wSum += w01;
      vxSum += gvx[i01] * w01;
      vySum += gvy[i01] * w01;
      spdSum += gspd[i01] * w01;
    }
    if (v11) {
      wSum += w11;
      vxSum += gvx[i11] * w11;
      vySum += gvy[i11] * w11;
      spdSum += gspd[i11] * w11;
    }

    if (wSum < 0.08) {
      out.valid = false;
      return false;
    }

    const invW = 1 / wSum;
    out.vx = vxSum * invW;
    out.vy = vySum * invW;
    out.speed = spdSum * invW;
    out.valid = true;
    return true;
  }

  /**
   * Advances particles using RK2 midpoint integration, fades previous trails via
   * destination-in, and renders 10 speed-bucketed streamline batches.
   */
  stepAndRender(dt) {
    if (!this.enabled) {
      if (!this._isCanvasClean) {
        this.clearTrails();
      }
      return;
    }
    if (!this._hasValidGrid || this.width <= 0 || this.height <= 0) {
      return;
    }

    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.05, dt) : 0;
    if (safeDt === 0) {
      return;
    }
    this._isCanvasClean = false;

    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Fade existing trails with destination-in (preserves transparency over #overlay-canvas)
    this._frameCounter += 1;
    const baseFade = this.reducedMotion ? 0.86 : 0.935;
    let fadeAlpha = Math.min(0.945, Math.pow(baseFade, safeDt * 60));
    // Periodic slightly deeper fade clears 8-bit premultiplied alpha quantization ghosts
    if (this._frameCounter % 30 === 0 && fadeAlpha > 0.84) {
      fadeAlpha = 0.84;
    }

    const prevOp = ctx.globalCompositeOperation;
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = `rgba(0,0,0,${fadeAlpha.toFixed(3)})`;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.globalCompositeOperation = prevOp === 'destination-in' ? 'source-over' : prevOp;

    // 2. Advect particles (RK2 midpoint integration) and bin into 10 speed buckets
    const bucketLen = this._bucketLen;
    bucketLen.fill(0);

    const zoomDamp = this._scaleFactor > 1 ? Math.pow(this._scaleFactor, -0.25) : 1;
    const motionScale = this.reducedMotion ? 0.34 : 1.0;
    const advect = safeDt * VELOCITY_MULTIPLIER * zoomDamp * motionScale;

    const pX = this._pX;
    const pY = this._pY;
    const pAge = this._pAge;
    const pMaxAge = this._pMaxAge;
    const g = this._tmpGridSample;
    const isEq = this._mode === 'equirectangular';
    const mapMinX = this._mapMinX;
    const mapMaxX = this._mapMaxX;
    const mapSpanX = mapMaxX - mapMinX;
    const maxJumpSq = MAX_FRAME_JUMP_PX * MAX_FRAME_JUMP_PX;
    const count = this.activeCount;

    for (let i = 0; i < count; i += 1) {
      const age = pAge[i] + safeDt;
      if (age >= pMaxAge[i]) {
        this._respawnParticle(i, false);
        continue;
      }
      pAge[i] = age;

      const x = pX[i];
      const y = pY[i];

      if (!this._sampleGrid(x, y, g)) {
        this._respawnParticle(i, false);
        continue;
      }

      const vx1 = g.vx;
      const vy1 = g.vy;
      const spd1 = g.speed;

      // RK2 midpoint sample
      const mx = x + 0.5 * advect * vx1;
      const my = y + 0.5 * advect * vy1;

      let vx = vx1;
      let vy = vy1;
      let spd = spd1;

      if (this._sampleGrid(mx, my, g)) {
        vx = g.vx;
        vy = g.vy;
        spd = g.speed;
      }

      let nx = x + advect * vx;
      const ny = y + advect * vy;

      // Handle horizontal wrapping across antimeridian only when full 360° span is visible
      if (isEq && this._eqFullWorldX && mapSpanX > 40) {
        if (nx < mapMinX || nx > mapMaxX) {
          if (ny < this._mapMinY || ny > this._mapMaxY) {
            this._respawnParticle(i, false);
          } else if (nx < mapMinX) {
            pX[i] = mapMaxX - ((mapMinX - nx) % mapSpanX);
            pY[i] = ny;
          } else {
            pX[i] = mapMinX + ((nx - mapMaxX) % mapSpanX);
            pY[i] = ny;
          }
          continue;
        }
      }

      if (!this._isPointInsideBounds(nx, ny)) {
        this._respawnParticle(i, false);
        continue;
      }

      const dx = nx - x;
      const dy = ny - y;
      if (dx * dx + dy * dy > maxJumpSq) {
        this._respawnParticle(i, false);
        continue;
      }

      pX[i] = nx;
      pY[i] = ny;

      if (spd < 0.03) {
        continue;
      }

      const b = speedToBucket(spd);
      const bIdx = bucketLen[b];
      const coords = this._bucketCoords[b];
      coords[bIdx] = x;
      coords[bIdx + 1] = y;
      coords[bIdx + 2] = nx;
      coords[bIdx + 3] = ny;
      bucketLen[b] = bIdx + 4;
    }

    // 3. Batch-draw strokes per wind-speed color bucket
    ctx.save();
    if (!isEq && this._radius > 0) {
      ctx.beginPath();
      ctx.arc(this._cx, this._cy, this._radius, 0, Math.PI * 2);
      ctx.clip();
    } else if (isEq) {
      ctx.beginPath();
      ctx.rect(
        this._mapMinX,
        this._mapMinY,
        Math.max(1, this._mapMaxX - this._mapMinX),
        Math.max(1, this._mapMaxY - this._mapMinY)
      );
      ctx.clip();
    }

    ctx.lineCap = 'round';
    for (let b = 0; b < BUCKET_COUNT; b += 1) {
      const len = bucketLen[b];
      if (len === 0) continue;

      const coords = this._bucketCoords[b];
      ctx.beginPath();
      ctx.strokeStyle = BUCKET_STYLES[b];
      ctx.lineWidth = BUCKET_WIDTHS[b];
      for (let j = 0; j < len; j += 4) {
        ctx.moveTo(coords[j], coords[j + 1]);
        ctx.lineTo(coords[j + 2], coords[j + 3]);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  destroy() {
    this.clearTrails();
    this._projLon = new Float32Array(0);
    this._projLat = new Float32Array(0);
    this._projValid = new Uint8Array(0);
    this.gridVx = new Float32Array(0);
    this.gridVy = new Float32Array(0);
    this.gridSpeed = new Float32Array(0);
    this.gridValid = new Uint8Array(0);
    this._validSpawnCells = new Int32Array(0);
    this._hasValidGrid = false;
  }
}
