/*
 * GeoBlob AR viewer: shows a GeoBlob model on top of (or under) its printed map, tracked by the phone camera.
 * Image tracking: MindAR (MIT, https://github.com/hiukim/mind-ar-js), loaded from jsDelivr when AR starts.
 * Packs come from ?p=<folder relative to this page> (made by the AR… export of GeoBlob Modeller), or with ?local=1 from
 * the modeller tab that opened this page (postMessage), for trying a pack without hosting it.
 *
 * Coordinates: the model is built in "map units": origin at the map centre, x to the right (east), y up the map
 * (north), z out of the paper, with the map width as unit. A model point maps to ((x - cx) / W, (y - cy) / W,
 * (z - zref) · VE / W). MindAR's anchor uses the same axes with the tracked image width as unit; newer packs track the
 * map inside a black-and-white border, so the model is scaled by meta.mapInTarget (map width / tracked image width).
 *
 * Look inside: "Slice" clips the model with a plane (facing the phone, fixed, or horizontal) and draws the cut face
 * from a 3-D texture of the cell labels, so it is exact at any angle and costs nothing per frame. "Explode" lifts the
 * units apart and splits the block into four quarters, each with its own faces where it was cut.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const MINDAR_THREE = 'https://cdn.jsdelivr.net/npm/mind-ar@1.2.5/dist/mindar-image-three.prod.js';
const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);

const state = {
  mode: 'below', ve: 4, cutE: 1, cutN: 1, visible: [],
  look: 'whole',            // whole | slice | explode
  slice: 0.5, sliceDir: 'face', // face (follows the phone) | fixed | top
  lift: 0.35, split: 0.35
};
let pack = null;           // { meta, labels: Int8Array, targetUrl, mapUrl, printUrl }
let root = null;           // THREE.Group in map units
let rebuildQueued = false;
let running = null;        // { stop() }
let built = null;          // what the current meshes were built for: { explode, mode }
const clipPlanes = [];     // shared by the model and wall materials: empty, or the slice plane in world space
const sliceLocal = new THREE.Plane(), sliceDir = new THREE.Vector3(0, 1, 0);
let cap = null;            // cut-face mesh (slice)
let labTex = null, palTex = null;

// ---------------------------------------------------------------- loading
function fail(msg) { $('sub').textContent = msg; $('sub').classList.add('err'); }

async function ungzip(buf) {
  const ds = new DecompressionStream('gzip');
  return new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(ds)).arrayBuffer());
}

async function fromFiles(get) {
  const meta = JSON.parse(new TextDecoder().decode(await get('ar.json')));
  let bin = await get(meta.labels.file);
  if (meta.labels.encoding === 'gzip') bin = await ungzip(bin);
  const labels = new Int8Array(bin.buffer, bin.byteOffset, bin.byteLength);
  const g = meta.grid;
  if (labels.length !== g.ncol * g.nrow * g.nz) throw new Error('model.bin has ' + labels.length + ' cells, ar.json says ' + g.ncol * g.nrow * g.nz);
  const blobUrl = async (name, type) => URL.createObjectURL(new Blob([await get(name)], { type }));
  return { meta, labels, targetUrl: await blobUrl(meta.target, 'application/octet-stream'), mapUrl: await blobUrl(meta.map, 'image/png'), printUrl: meta.print ? await blobUrl(meta.print, 'image/png') : null };
}

function loadFromUrl(p) {
  const base = new URL(p.endsWith('/') ? p : p + '/', location.href);
  return fromFiles(async (name) => {
    const r = await fetch(new URL(name, base));
    if (!r.ok) throw new Error(name + ': HTTP ' + r.status);
    return new Uint8Array(await r.arrayBuffer());
  });
}

function loadFromOpener() {
  return new Promise((resolve, reject) => {
    if (!window.opener) { reject(new Error('Open this page from the AR… dialog of GeoBlob Modeller (“Try it here”).')); return; }
    const ping = setInterval(() => { try { window.opener.postMessage('geoblob-ar-ready', location.origin); } catch (e) { /* closed */ } }, 400);
    window.addEventListener('message', function on(ev) {
      if (ev.origin !== location.origin || !ev.data || ev.data.type !== 'geoblob-ar-pack') return;
      window.removeEventListener('message', on); clearInterval(ping);
      const files = ev.data.files;
      fromFiles(async (name) => { if (!files[name]) throw new Error('the pack has no ' + name); return files[name]; }).then(resolve, reject);
    });
  });
}

// ---------------------------------------------------------------- geometry helpers
function hexRgb(h) { const n = parseInt(String(h || '#888888').replace('#', ''), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
const effMode = () => (state.look === 'explode' ? 'above' : state.mode); // exploded pieces would vanish under the paper
function frame() { // map-unit transforms for the current settings
  const { meta } = pack, g = meta.grid, d = meta.domain;
  const W = d.xmax - d.xmin, cx = (d.xmin + d.xmax) / 2, cy = (d.ymin + d.ymax) / 2;
  const zref = effMode() === 'below' ? meta.ztop : d.zmin, ve = state.ve;
  return { g, d, W, cx, cy, zref, ve, hh: (d.ymax - d.ymin) / W / 2, Z: (z) => (z - zref) * ve / W };
}

// ---------------------------------------------------------------- model mesh (exposed cell faces, merged into runs)
// keyOf(k, r, c) splits the model into pieces (for Explode): faces between pieces are kept, so each piece is closed.
function buildMeshes(keyOf) {
  const { labels: L } = pack, f = frame(), g = f.g;
  const ncol = g.ncol, nrow = g.nrow, nz = g.nz, n = ncol * nrow;
  const X = (x) => (x - f.cx) / f.W, Y = (y) => (y - f.cy) / f.W, Z = f.Z;
  const cmax = Math.ceil(state.cutE * ncol), rmin = Math.floor((1 - state.cutN) * nrow), vis = state.visible;
  const show = (k, r, c) => {
    if (k < 0 || k >= nz || r < rmin || r >= nrow || c < 0 || c >= cmax) return false;
    const v = L[k * n + r * ncol + c];
    return v >= 0 && vis[v];
  };
  const key = keyOf || (() => 0);
  const lab = (k, r, c) => L[k * n + r * ncol + c];
  // a face of (k, r, c) towards (k2, r2, c2) is drawn when the neighbour is empty, hidden or in another piece
  const open = (k, r, c, k2, r2, c2) => !show(k2, r2, c2) || (keyOf && key(k2, r2, c2) !== key(k, r, c));
  const cols = pack.meta.units.map((u) => hexRgb(u.color));
  const pieces = new Map();
  const quad = (p, v, shade, kk) => {
    let pc = pieces.get(kk);
    if (!pc) { pc = { pos: [], col: [] }; pieces.set(kk, pc); }
    const c = cols[v], r = Math.min(255, c[0] * shade), gg = Math.min(255, c[1] * shade), b = Math.min(255, c[2] * shade);
    for (let j = 0; j < 4; j++) { pc.pos.push(p[j][0], p[j][1], p[j][2]); pc.col.push(r, gg, b); }
  };
  const xs = (c) => X(g.xoff + c * g.delr), ys = (r) => Y(g.yoff + (nrow - r) * g.delc); // ys(r) = north edge of row r
  // faces facing up/down/north/south, merged along columns
  const rowDirs = [[-1, 0, 1], [1, 0, 0.55], [0, -1, 0.78], [0, 1, 0.9]]; // [dk, dr, shade]
  for (let k = 0; k < nz; k++) {
    const z1 = Z(g.zmax - k * g.dz), z0 = Z(g.zmax - (k + 1) * g.dz);
    for (let r = rmin; r < nrow; r++) {
      const y1 = ys(r), y0 = ys(r + 1);
      for (const [dk, dr, sh] of rowDirs) {
        let c = 0;
        while (c < cmax) {
          if (!show(k, r, c) || !open(k, r, c, k + dk, r + dr, c)) { c++; continue; }
          const v = lab(k, r, c), kk = key(k, r, c), c0 = c;
          c++;
          while (c < cmax && show(k, r, c) && lab(k, r, c) === v && key(k, r, c) === kk && open(k, r, c, k + dk, r + dr, c)) c++;
          const x0 = xs(c0), x1 = xs(c);
          if (dk === -1) quad([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], v, sh, kk);
          else if (dk === 1) quad([[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]], v, sh, kk);
          else if (dr === -1) quad([[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]], v, sh, kk);
          else quad([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], v, sh, kk);
        }
      }
    }
  }
  // faces facing east/west, merged along rows
  for (let k = 0; k < nz; k++) {
    const z1 = Z(g.zmax - k * g.dz), z0 = Z(g.zmax - (k + 1) * g.dz);
    for (let c = 0; c < cmax; c++) {
      for (const [dc, sh] of [[1, 0.84], [-1, 0.68]]) {
        let r = rmin;
        while (r < nrow) {
          if (!show(k, r, c) || !open(k, r, c, k, r, c + dc)) { r++; continue; }
          const v = lab(k, r, c), kk = key(k, r, c), r0 = r;
          r++;
          while (r < nrow && show(k, r, c) && lab(k, r, c) === v && key(k, r, c) === kk && open(k, r, c, k, r, c + dc)) r++;
          const y1 = ys(r0), y0 = ys(r);
          if (dc === 1) { const x = xs(c + 1); quad([[x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]], v, sh, kk); }
          else { const x = xs(c); quad([[x, y1, z0], [x, y0, z0], [x, y0, z1], [x, y1, z1]], v, sh, kk); }
        }
      }
    }
  }
  let faces = 0;
  const out = [];
  pieces.forEach((pc, kk) => {
    const nq = pc.pos.length / 12, idx = new Uint32Array(nq * 6);
    for (let i = 0; i < nq; i++) { const o = i * 4, j = i * 6; idx[j] = o; idx[j + 1] = o + 1; idx[j + 2] = o + 2; idx[j + 3] = o; idx[j + 4] = o + 2; idx[j + 5] = o + 3; }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pc.pos), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(pc.col), 3, true));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    out.push({ key: kk, geo });
    faces += nq;
  });
  return { pieces: out, faces };
}

// ---------------------------------------------------------------- cut face (slice) from a 3-D label texture
function makeCap() {
  const g = pack.meta.grid, n = g.ncol * g.nrow * g.nz, data = new Uint8Array(n);
  for (let i = 0; i < n; i++) data[i] = pack.labels[i] + 1; // 0 = empty
  labTex = new THREE.Data3DTexture(data, g.ncol, g.nrow, g.nz);
  labTex.format = THREE.RedFormat; labTex.type = THREE.UnsignedByteType;
  labTex.minFilter = labTex.magFilter = THREE.NearestFilter; labTex.unpackAlignment = 1; labTex.needsUpdate = true;
  palTex = new THREE.DataTexture(new Uint8Array(256 * 4), 256, 1, THREE.RGBAFormat);
  palTex.minFilter = palTex.magFilter = THREE.NearestFilter;
  updatePalette();
  const mat = new THREE.ShaderMaterial({
    uniforms: { uLab: { value: labTex }, uPal: { value: palTex }, uA: { value: new THREE.Vector3() }, uB: { value: new THREE.Vector3() }, uCut: { value: new THREE.Vector2(1, 0) } },
    vertexShader: 'varying vec3 vP; void main() { vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: [
      'precision highp sampler3D;',
      'uniform sampler3D uLab; uniform sampler2D uPal; uniform vec3 uA; uniform vec3 uB; uniform vec2 uCut; varying vec3 vP;',
      'void main() {',
      '  vec3 t = vP * uA + uB;',
      '  if (any(lessThan(t, vec3(0.0))) || any(greaterThan(t, vec3(1.0))) || t.x > uCut.x || t.y < uCut.y) discard;',
      '  float l = texture(uLab, t).r * 255.0;',
      '  if (l < 0.5) discard;',
      '  vec4 c = texture2D(uPal, vec2((l + 0.5) / 256.0, 0.5));',
      '  if (c.a < 0.5) discard;',
      '  gl_FragColor = vec4(c.rgb, 1.0);',
      '}'].join('\n'),
    side: THREE.DoubleSide
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  const m = new THREE.Mesh(geo, mat);
  m.name = 'cap'; m.frustumCulled = false; m.visible = false;
  return m;
}
function updatePalette() {
  if (!palTex) return;
  const d = palTex.image.data;
  pack.meta.units.forEach((u, v) => { const c = hexRgb(u.color); d.set([c[0], c[1], c[2], state.visible[v] ? 255 : 0], (v + 1) * 4); });
  palTex.needsUpdate = true;
}
function updateCapUniforms() {
  if (!cap) return;
  const f = frame(), g = f.g, u = cap.material.uniforms;
  u.uA.value.set(f.W / (g.ncol * g.delr), -f.W / (g.nrow * g.delc), -f.W / (f.ve * g.nz * g.dz));
  u.uB.value.set((f.cx - g.xoff) / (g.ncol * g.delr), 1 - (f.cy - g.yoff) / (g.nrow * g.delc), (g.zmax - f.zref) / (g.nz * g.dz));
  u.uCut.value.set(Math.ceil(state.cutE * g.ncol) / g.ncol, Math.floor((1 - state.cutN) * g.nrow) / g.nrow);
}

// Each frame: place the slice plane (in map units, then in world space for the clipping) and the cut face on it.
const _v = new THREE.Vector3(), _t = new THREE.Vector3();
function updateSlice(camera) {
  if (!root || !cap) return;
  if (state.look !== 'slice') { clipPlanes.length = 0; cap.visible = false; return; }
  const f = frame(), zt = f.Z(pack.meta.ztop) + 0.002, zb = f.Z(f.d.zmin) - 0.002, hw = 0.501, hh = f.hh + 0.001;
  const p = cap.geometry.attributes.position, s = state.slice;
  root.updateWorldMatrix(true, false);
  if (state.sliceDir === 'top') {
    const h = zt - s * (zt - zb);
    sliceLocal.set(_v.set(0, 0, -1), h); // keeps z <= h
    p.array.set([-hw, -hh, h, hw, -hh, h, hw, hh, h, -hw, hh, h]);
  } else {
    if (state.sliceDir === 'face') { // horizontal direction from the phone to the map centre
      camera.getWorldPosition(_v); root.worldToLocal(_v);
      _t.set(-_v.x, -_v.y, 0);
      if (_t.lengthSq() > 1e-6) sliceDir.lerp(_t.normalize(), 0.2).setZ(0).normalize();
    }
    const nx = sliceDir.x, ny = sliceDir.y, ext = hw * Math.abs(nx) + hh * Math.abs(ny);
    const t = -ext + s * 2 * ext; // s = 0: nothing cut; s = 1: all cut
    sliceLocal.set(_v.set(nx, ny, 0), -t); // keeps the far side (n·p >= t)
    const L = hw * Math.abs(ny) + hh * Math.abs(nx), cx = nx * t, cy = ny * t, ux = -ny * L, uy = nx * L;
    p.array.set([cx - ux, cy - uy, zb, cx + ux, cy + uy, zb, cx + ux, cy + uy, zt, cx - ux, cy - uy, zt]);
  }
  p.needsUpdate = true;
  cap.visible = true;
  if (!clipPlanes.length) clipPlanes.push(new THREE.Plane());
  clipPlanes[0].copy(sliceLocal).applyMatrix4(root.matrixWorld);
}

// ---------------------------------------------------------------- scene graph in map units
function makeRoot(preview) {
  const { meta } = pack, d = meta.domain, asp = (d.ymax - d.ymin) / (d.xmax - d.xmin);
  const grp = new THREE.Group();
  const model = new THREE.Group(); model.name = 'model';
  grp.add(model);
  // Under the map: a large sheet with a map-sized hole that hides everything below the paper outside the map,
  // so the model looks like it sits in a pit under the map. Invisible in AR (the real paper shows), visible as a table in preview.
  const ring = new THREE.Group(); ring.name = 'ring';
  const R = 30, hw = 0.5, hh = asp / 2;
  const occ = preview ? new THREE.MeshBasicMaterial({ color: 0xd9d4c7 }) : new THREE.MeshBasicMaterial({ colorWrite: false });
  [[-R, R, hh, R], [-R, R, -R, -hh], [-R, -hw, -hh, hh], [hw, R, -hh, hh]].forEach(([x0, x1, y0, y1]) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, y1 - y0), occ);
    m.position.set((x0 + x1) / 2, (y0 + y1) / 2, 0.0005);
    m.renderOrder = -1;
    ring.add(m);
  });
  grp.add(ring);
  // the map itself (preview only: in AR the printed map is the real thing)
  if (preview) {
    const tex = new THREE.TextureLoader().load(pack.mapUrl);
    const paper = new THREE.Mesh(new THREE.PlaneGeometry(1, asp), new THREE.MeshBasicMaterial({ map: tex }));
    paper.name = 'paper'; paper.position.z = -0.0005;
    grp.add(paper);
  }
  const frameLine = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-hw, -hh, 0.001), new THREE.Vector3(hw, -hh, 0.001), new THREE.Vector3(hw, hh, 0.001), new THREE.Vector3(-hw, hh, 0.001)]),
    new THREE.LineBasicMaterial({ color: 0xff9800 }));
  frameLine.name = 'frame';
  grp.add(frameLine);
  if (!cap) cap = makeCap();
  grp.add(cap);
  return grp;
}

const modelMat = new THREE.MeshBasicMaterial({ vertexColors: true, clippingPlanes: clipPlanes });
const wallMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, clippingPlanes: clipPlanes });

function rebuild() {
  if (!root) return;
  const t = performance.now(), f = frame(), g = f.g, explode = state.look === 'explode';
  const cs = Math.floor(g.ncol / 2), rs = Math.floor(g.nrow / 2), n = g.ncol * g.nrow, L = pack.labels;
  const keyOf = explode ? (k, r, c) => ((c >= cs ? 1 : 0) + (r >= rs ? 2 : 0)) * 128 + L[k * n + r * g.ncol + c] : null;
  const { pieces, faces } = buildMeshes(keyOf);
  const model = root.getObjectByName('model');
  model.children.slice().forEach((m) => { m.geometry.dispose(); model.remove(m); });
  pieces.forEach((pc) => {
    const m = new THREE.Mesh(pc.geo, modelMat);
    m.userData = { quarter: pc.key >> 7, unit: pc.key & 127 };
    model.add(m);
  });
  built = { explode };
  applyExplode();
  const below = effMode() === 'below';
  root.getObjectByName('ring').visible = below;
  // pit walls from the paper down to the model base, just outside the model box: where the ground lies below the
  // paper (valleys, a cut-away part) you look at the wall, not through the pit at the table or camera picture
  const old = root.getObjectByName('walls');
  if (old) { old.geometry.dispose(); root.remove(old); }
  if (below) {
    const d = f.d, hw = 0.5 + 0.0008, hh = f.hh + 0.0008, zb = f.Z(d.zmin) - 0.0008;
    const P = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]], pos = [], col = [];
    for (let j = 0; j < 4; j++) {
      const a = P[j], b = P[(j + 1) % 4], s = [0.42, 0.36, 0.3, 0.36][j];
      pos.push(a[0], a[1], 0, b[0], b[1], 0, b[0], b[1], zb, a[0], a[1], 0, b[0], b[1], zb, a[0], a[1], zb);
      for (let v = 0; v < 6; v++) col.push(0.55 * s / 0.42, 0.48 * s / 0.42, 0.4 * s / 0.42);
    }
    pos.push(-hw, -hh, zb, hw, -hh, zb, hw, hh, zb, -hw, -hh, zb, hw, hh, zb, -hw, hh, zb);
    for (let v = 0; v < 6; v++) col.push(0.25, 0.22, 0.19);
    const wg = new THREE.BufferGeometry();
    wg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    wg.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    const walls = new THREE.Mesh(wg, wallMat);
    walls.name = 'walls';
    root.add(walls);
  }
  const paper = root.getObjectByName('paper');
  if (paper) paper.visible = !below;
  updateCapUniforms();
  window.__gbar = { faces, pieces: pieces.length, ms: Math.round(performance.now() - t) };
}
// Explode: units rise in order of age (youngest highest), the four quarters move apart; no rebuild needed.
function applyExplode() {
  const model = root && root.getObjectByName('model');
  if (!model) return;
  const present = unitOrder();
  const gap = 0.3 / Math.max(1, present.length - 1), spread = 0.12;
  model.children.forEach((m) => {
    if (!built || !built.explode) { m.position.set(0, 0, 0); return; }
    const qd = m.userData.quarter, rank = Math.max(0, present.indexOf(m.userData.unit));
    m.position.set((qd & 1 ? 1 : -1) * spread * state.split, (qd & 2 ? -1 : 1) * spread * state.split, rank * gap * state.lift);
  });
}
let _order = null;
function unitOrder() { // units present in the model, oldest (lowest) first
  if (_order) return _order;
  const seen = new Uint8Array(pack.meta.units.length);
  for (let i = 0; i < pack.labels.length; i++) { const v = pack.labels[i]; if (v >= 0) seen[v] = 1; }
  _order = [];
  seen.forEach((s, v) => { if (s) _order.push(v); });
  return _order;
}
function queueRebuild() {
  if (rebuildQueued) return;
  rebuildQueued = true;
  requestAnimationFrame(() => { rebuildQueued = false; rebuild(); });
}

// ---------------------------------------------------------------- controls
function initPanel() {
  const m = pack.meta, d = m.domain, W = d.xmax - d.xmin;
  // vertical exaggeration: at least what the pack asks for, and enough for the model to be about 0.4 map widths deep
  const thick = Math.max(1e-6, m.ztop - d.zmin), auto = Math.round(0.4 * W / thick);
  state.ve = Math.max(1, Math.min(30, Math.max(m.ve || 1, auto)));
  state.visible = m.units.map(() => true);
  $('ve').value = state.ve;
  const out = () => {
    $('veOut').textContent = state.ve + '×';
    $('cutEOut').textContent = Math.round(state.cutE * 100) + '%';
    $('cutNOut').textContent = Math.round(state.cutN * 100) + '%';
    $('sliceOut').textContent = Math.round(state.slice * 100) + '%';
    $('liftOut').textContent = Math.round(state.lift * 100) + '%';
    $('splitOut').textContent = Math.round(state.split * 100) + '%';
    document.querySelectorAll('#modeSeg button').forEach((b) => { b.classList.toggle('on', b.dataset.mode === effMode()); b.disabled = state.look === 'explode'; });
    document.querySelectorAll('#lookSeg button').forEach((b) => b.classList.toggle('on', b.dataset.look === state.look));
    document.querySelectorAll('#dirSeg button').forEach((b) => b.classList.toggle('on', b.dataset.dir === state.sliceDir));
    $('panel').dataset.look = state.look;
  };
  out();
  const slider = (id, keyName, after) => {
    $(id).value = state[keyName];
    $(id).addEventListener('input', (e) => { state[keyName] = +e.target.value; out(); after(); });
  };
  slider('ve', 've', queueRebuild);
  slider('cutE', 'cutE', queueRebuild);
  slider('cutN', 'cutN', queueRebuild);
  slider('slice', 'slice', () => {});
  slider('lift', 'lift', applyExplode);
  slider('split', 'split', applyExplode);
  document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => { state.mode = b.dataset.mode; out(); queueRebuild(); }));
  document.querySelectorAll('#lookSeg button').forEach((b) => b.addEventListener('click', () => {
    const was = state.look; state.look = b.dataset.look; out();
    if ((was === 'explode') !== (state.look === 'explode')) queueRebuild();
  }));
  document.querySelectorAll('#dirSeg button').forEach((b) => b.addEventListener('click', () => { state.sliceDir = b.dataset.dir; out(); }));
  // units that occur in the model, youngest first (units are listed oldest first)
  const box = $('units');
  unitOrder().slice().reverse().forEach((k) => {
    const u = m.units[k], b = document.createElement('button');
    b.innerHTML = '<i></i>'; b.querySelector('i').style.background = u.color; b.append(u.name);
    b.title = 'Show or hide ' + u.name;
    b.addEventListener('click', () => { state.visible[k] = !state.visible[k]; b.classList.toggle('off', !state.visible[k]); updatePalette(); queueRebuild(); });
    box.appendChild(b);
  });
  $('toggle').addEventListener('click', () => setPanelMin(!$('panel').classList.contains('min')));
}
function setPanelMin(min) { $('panel').classList.toggle('min', min); $('toggle').textContent = min ? '▴ more controls' : '▾ fewer controls'; }

function showHud(on) {
  $('start').hidden = on; $('start').style.display = on ? 'none' : '';
  $('hud').hidden = !on; $('panel').hidden = !on;
  if (!on) $('guide').hidden = true;
}
function setTrack(text, on, gyro) { $('track').textContent = text; $('track').classList.toggle('on', on && !gyro); $('track').classList.toggle('gyro', !!gyro); }

// ---------------------------------------------------------------- full screen (hides the browser's address bar)
function goFull() { // must run inside a tap (user gesture)
  const el = document.documentElement;
  if (!document.fullscreenElement && el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' }).catch(() => { /* not allowed: keep going */ });
}
function initFull() {
  const b = $('full');
  if (!document.fullscreenEnabled) { b.hidden = true; return; }
  const icon = () => { b.textContent = document.fullscreenElement ? '⤡' : '⤢'; b.title = document.fullscreenElement ? 'Leave full screen' : 'Full screen'; };
  b.addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else goFull(); });
  document.addEventListener('fullscreenchange', icon); icon();
}

// ---------------------------------------------------------------- gyroscope: the phone's orientation, as a three.js camera quaternion
// (same conversion as three's old DeviceOrientationControls: camera looking out of the back of the phone)
const gyro = { q: new THREE.Quaternion(), ok: false };
(function () {
  const e = new THREE.Euler(), q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5)), z = new THREE.Vector3(0, 0, 1), D = Math.PI / 180;
  addEventListener('deviceorientation', (ev) => {
    if (ev.alpha === null || ev.beta === null || ev.gamma === null) return;
    const orient = ((screen.orientation && screen.orientation.angle) || window.orientation || 0) * D;
    e.set(ev.beta * D, ev.alpha * D, -ev.gamma * D, 'YXZ');
    gyro.q.setFromEuler(e).multiply(q1).multiply(q0.setFromAxisAngle(z, -orient));
    gyro.ok = true;
  });
})();

// ---------------------------------------------------------------- AR (camera + image tracking)
async function startAR() {
  goFull();
  $('goAR').disabled = true; $('sub').textContent = 'Loading the image tracker…'; $('sub').classList.remove('err');
  let MindARThree;
  try { ({ MindARThree } = await import(MINDAR_THREE)); }
  catch (e) { fail('Could not load the image tracker (needs the internet once): ' + e.message); $('goAR').disabled = false; return; }
  // warmupTolerance 1: show the model on the first matched frame; missTolerance 20: keep it (at its last place) for
  // about two thirds of a second when tracking drops out, while the tracker looks for the map again
  const mindar = new MindARThree({
    container: $('stage'), imageTargetSrc: pack.targetUrl, maxTrack: 1,
    filterMinCF: 0.0005, filterBeta: 5, warmupTolerance: 1, missTolerance: 20, uiScanning: 'no', uiLoading: 'yes'
  });
  const { renderer, scene, camera } = mindar;
  renderer.outputEncoding = THREE.LinearEncoding; // colours as in the modeller
  renderer.localClippingEnabled = true;
  setTrack('Looking for the map…', false);
  root = makeRoot(false);
  root.scale.setScalar(pack.meta.mapInTarget || 1);
  rebuild();
  const anchor = mindar.addAnchor(0);
  anchor.group.add(root);
  let frozen = false;
  // When the camera loses the map (tilting the phone to look at the model from the side, the map leaving the picture)
  // the model is kept in place for a while with the gyroscope: it is turned by the phone's rotation since the last
  // tracked frame. Moving the phone sideways is not measured, so this only bridges short gaps until the map is found again.
  const GYRO_HOLD_MS = 8000;
  let last = null, holdUntil = 0;
  const qd = new THREE.Quaternion(), md = new THREE.Matrix4();
  // only frames the tracker really matched: in its grace period after a miss MindAR repeats the last pose
  const tracked = () => { const ts = mindar.controller && mindar.controller.trackingStates; return !!(ts && ts[0] && ts[0].isTracking); };
  anchor.onTargetUpdate = () => { if (anchor.visible && gyro.ok && tracked()) last = { m: anchor.group.matrix.clone(), q: gyro.q.clone() }; };
  anchor.onTargetFound = () => { holdUntil = 0; setTrack('Map found', true); $('guide').hidden = true; };
  anchor.onTargetLost = () => {
    if (frozen) return;
    if (gyro.ok && last) { holdUntil = performance.now() + GYRO_HOLD_MS; anchor.group.visible = true; setTrack('Map out of view: gyro', true, true); return; }
    setTrack('Looking for the map…', false); $('guide').hidden = false;
  };
  const gyroHold = () => {
    if (frozen || !last || tracked() || !(holdUntil || anchor.visible)) return;
    if (holdUntil && performance.now() > holdUntil) { holdUntil = 0; anchor.group.visible = false; setTrack('Looking for the map…', false); $('guide').hidden = false; return; }
    qd.copy(gyro.q).invert().multiply(last.q); // camera now <- camera at the last tracked frame
    anchor.group.matrix.copy(md.makeRotationFromQuaternion(qd).multiply(last.m));
    anchor.group.matrixWorldNeedsUpdate = true;
  };
  showHud(true);
  setPanelMin(true); // keep the camera picture clear; ▴ opens the controls
  showGuide();
  $('sub').textContent = 'Ready.';
  try { await mindar.start(); }
  catch (e) { showHud(false); fail('The camera did not start: ' + (e && e.message ? e.message : 'permission denied or no camera') + '. The page needs https:// and camera permission.'); $('goAR').disabled = false; return; }
  renderer.setAnimationLoop(() => { gyroHold(); updateSlice(camera); renderer.render(scene, camera); });
  // Freeze: stop the camera and the tracker and keep the last picture and model position, so the phone can be put
  // down and the model looked into with the controls
  const hold = $('hold');
  hold.hidden = false;
  hold.onclick = () => {
    if (!frozen) {
      frozen = true; mindar.controller.stopProcessVideo(); mindar.video.pause();
      hold.textContent = '▶'; hold.title = 'Live camera again';
      setTrack(anchor.group.visible ? 'Frozen' : 'Frozen (no map)', anchor.group.visible);
    } else {
      frozen = false; hold.textContent = '⏸'; hold.title = 'Freeze the picture';
      anchor.group.visible = false; anchor.visible = false; holdUntil = 0; last = null; // MindAR's own flag: so that it reports "found" again
      setTrack('Looking for the map…', false); $('guide').hidden = false;
      mindar.video.play(); mindar.controller.processVideo(mindar.video);
    }
  };
  // MindAR cannot be started a second time in the same page (its GPU kernels break), so leaving AR reloads the page
  running = { stop: () => { renderer.setAnimationLoop(null); try { mindar.stop(); } catch (e) { /* already stopped */ } location.reload(); } };
  window.__gbarMindar = mindar;
}
// a frame with the tracked image's shape (map plus border) in the middle of the screen, until the map is found
function showGuide() {
  const d = pack.meta.domain, asp = (d.ymax - d.ymin) / (d.xmax - d.xmin), fr = pack.meta.mapInTarget || 1, b = (1 / fr - 1) / 2;
  const ta = (asp + 2 * b) / (1 + 2 * b), w = Math.min(innerWidth * 0.86, innerHeight * 0.6 / ta);
  const box = $('guide').querySelector('.box');
  box.style.width = w + 'px'; box.style.height = w * ta + 'px';
  $('guide').hidden = false;
}

// ---------------------------------------------------------------- 3-D preview without camera
function startPreview() {
  goFull();
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.localClippingEnabled = true;
  $('stage').appendChild(renderer.domElement);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x2a2f37);
  const camera = new THREE.PerspectiveCamera(40, 1, 0.005, 50); camera.up.set(0, 0, 1);
  camera.position.set(-0.25, -1.05, 0.75);
  const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true; controls.target.set(0, 0, -0.05);
  root = makeRoot(true);
  scene.add(root);
  rebuild();
  const resize = () => { const w = innerWidth, h = innerHeight; renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); };
  addEventListener('resize', resize); resize();
  renderer.setAnimationLoop(() => { controls.update(); updateSlice(camera); renderer.render(scene, camera); });
  setTrack('3D view', true);
  showHud(true);
  running = { stop: () => { renderer.setAnimationLoop(null); removeEventListener('resize', resize); controls.dispose(); renderer.dispose(); $('stage').innerHTML = ''; if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); } };
  window.__gbarView = { camera, controls, renderer, scene };
}

$('exit').addEventListener('click', () => { if (running) running.stop(); running = null; root = null; clipPlanes.length = 0; showHud(false); setTrack('Looking for the map…', false); $('goAR').disabled = false; $('sub').textContent = 'Ready.'; });

// ---------------------------------------------------------------- start
(async function main() {
  const p = q.get('p');
  try {
    if (q.get('local')) pack = await loadFromOpener();
    else if (p) pack = await loadFromUrl(p);
    else { fail('No model given: open this page from the QR code on a GeoBlob map sheet (…/ar/?p=packs/<name>/).'); return; }
  } catch (e) { fail('Could not load the model: ' + e.message); return; }
  const m = pack.meta;
  document.title = m.title + ' · GeoBlob AR';
  $('title').textContent = m.title; $('hudTitle').textContent = m.title;
  const g = m.grid;
  $('sub').textContent = m.units.length + ' units · ' + Math.round(m.domain.xmax - m.domain.xmin) + ' × ' + Math.round(m.domain.ymax - m.domain.ymin) + ' m · ' + g.ncol + '×' + g.nrow + '×' + g.nz + ' cells';
  if (pack.printUrl) { $('printLink').href = pack.printUrl; $('printLink').hidden = false; }
  initPanel();
  initFull();
  $('goAR').disabled = false; $('goPreview').disabled = false;
  $('goAR').addEventListener('click', startAR);
  $('goPreview').addEventListener('click', () => { $('goPreview').disabled = true; startPreview(); setTimeout(() => { $('goPreview').disabled = false; }, 500); });
  window.__gbarPack = pack; window.__gbarState = state; window.__gbarGyro = gyro;
})();
