/*
 * GeoBlob AR viewer: shows a GeoBlob model on top of (or under) its printed map, tracked by the phone camera.
 * Image tracking: MindAR (MIT, https://github.com/hiukim/mind-ar-js), loaded from jsDelivr when AR starts.
 * Packs come from ?p=<folder relative to this page> (made by the AR… export of GeoBlob Modeller), or with ?local=1 from
 * the modeller tab that opened this page (postMessage), for trying a pack without hosting it.
 *
 * Coordinates: MindAR's anchor has its origin at the centre of the tracked image, x to the right, y up the image and
 * z out of the paper, with the image width as unit. The map image is exactly the model extent, so a model point maps to
 * ((x - cx) / W, (y - cy) / W, (z - zref) · VE / W).
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const MINDAR_THREE = 'https://cdn.jsdelivr.net/npm/mind-ar@1.2.5/dist/mindar-image-three.prod.js';
const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);

const state = { mode: 'below', ve: 4, cutE: 1, cutN: 1, visible: [] };
let pack = null;           // { meta, labels: Int8Array, targetUrl, mapUrl, printUrl }
let root = null;           // THREE.Group in anchor (map) units
let rebuildQueued = false;
let running = null;        // { stop() }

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

// ---------------------------------------------------------------- model mesh (exposed cell faces, merged into runs)
function hexRgb(h) { const n = parseInt(String(h || '#888888').replace('#', ''), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }

function buildMesh() {
  const { meta, labels: L } = pack, g = meta.grid, d = meta.domain;
  const ncol = g.ncol, nrow = g.nrow, nz = g.nz, n = ncol * nrow;
  const W = d.xmax - d.xmin, cx = (d.xmin + d.xmax) / 2, cy = (d.ymin + d.ymax) / 2;
  const zref = state.mode === 'below' ? meta.ztop : d.zmin, ve = state.ve;
  const X = (x) => (x - cx) / W, Y = (y) => (y - cy) / W, Z = (z) => (z - zref) * ve / W;
  const cmax = Math.ceil(state.cutE * ncol), rmin = Math.floor((1 - state.cutN) * nrow), vis = state.visible;
  const show = (k, r, c) => {
    if (k < 0 || k >= nz || r < rmin || r >= nrow || c < 0 || c >= cmax) return false;
    const v = L[k * n + r * ncol + c];
    return v >= 0 && vis[v];
  };
  const lab = (k, r, c) => L[k * n + r * ncol + c];
  const cols = meta.units.map((u) => hexRgb(u.color));
  const pos = [], col = [];
  const quad = (p, v, shade) => {
    const c = cols[v], r = Math.min(255, c[0] * shade), gg = Math.min(255, c[1] * shade), b = Math.min(255, c[2] * shade);
    for (let j = 0; j < 4; j++) { pos.push(p[j][0], p[j][1], p[j][2]); col.push(r, gg, b); }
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
          if (!show(k, r, c) || show(k + dk, r + dr, c)) { c++; continue; }
          const v = lab(k, r, c), c0 = c;
          c++;
          while (c < cmax && show(k, r, c) && lab(k, r, c) === v && !show(k + dk, r + dr, c)) c++;
          const x0 = xs(c0), x1 = xs(c);
          if (dk === -1) quad([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], v, sh);
          else if (dk === 1) quad([[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]], v, sh);
          else if (dr === -1) quad([[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]], v, sh);
          else quad([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], v, sh);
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
          if (!show(k, r, c) || show(k, r, c + dc)) { r++; continue; }
          const v = lab(k, r, c), r0 = r;
          r++;
          while (r < nrow && show(k, r, c) && lab(k, r, c) === v && !show(k, r, c + dc)) r++;
          const y1 = ys(r0), y0 = ys(r);
          if (dc === 1) { const x = xs(c + 1); quad([[x, y0, z0], [x, y1, z0], [x, y1, z1], [x, y0, z1]], v, sh); }
          else { const x = xs(c); quad([[x, y1, z0], [x, y0, z0], [x, y0, z1], [x, y1, z1]], v, sh); }
        }
      }
    }
  }
  const nq = pos.length / 12, idx = new Uint32Array(nq * 6);
  for (let f = 0; f < nq; f++) { const o = f * 4, i = f * 6; idx[i] = o; idx[i + 1] = o + 1; idx[i + 2] = o + 2; idx[i + 3] = o; idx[i + 4] = o + 2; idx[i + 5] = o + 3; }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(col), 3, true));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  return { geo, faces: nq };
}

// ---------------------------------------------------------------- scene graph in map units
function makeRoot(preview) {
  const { meta } = pack, d = meta.domain, asp = (d.ymax - d.ymin) / (d.xmax - d.xmin);
  const grp = new THREE.Group();
  const model = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ vertexColors: true }));
  model.name = 'model';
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
  const frame = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-hw, -hh, 0.001), new THREE.Vector3(hw, -hh, 0.001), new THREE.Vector3(hw, hh, 0.001), new THREE.Vector3(-hw, hh, 0.001)]),
    new THREE.LineBasicMaterial({ color: 0xff9800 }));
  frame.name = 'frame';
  grp.add(frame);
  return grp;
}

function rebuild() {
  if (!root) return;
  const t = performance.now();
  const model = root.getObjectByName('model'), { geo, faces } = buildMesh();
  model.geometry.dispose(); model.geometry = geo;
  const below = state.mode === 'below';
  root.getObjectByName('ring').visible = below;
  // pit walls from the paper down to the model base, just outside the model box: where the ground lies below the
  // paper (valleys, a cut-away part) you look at the wall, not through the pit at the table or camera picture
  const old = root.getObjectByName('walls');
  if (old) { old.geometry.dispose(); root.remove(old); }
  if (below) {
    const d = pack.meta.domain, W = d.xmax - d.xmin, hw = 0.5 + 0.0008, hh = (d.ymax - d.ymin) / W / 2 + 0.0008;
    const zb = (d.zmin - pack.meta.ztop) * state.ve / W - 0.0008;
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
    const walls = new THREE.Mesh(wg, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }));
    walls.name = 'walls';
    root.add(walls);
  }
  const paper = root.getObjectByName('paper');
  if (paper) paper.visible = !below;
  window.__gbar = { faces, ms: Math.round(performance.now() - t) };
}
function queueRebuild() {
  if (rebuildQueued) return;
  rebuildQueued = true;
  requestAnimationFrame(() => { rebuildQueued = false; rebuild(); });
}

// ---------------------------------------------------------------- controls
function initPanel() {
  const m = pack.meta;
  state.ve = m.ve || 4;
  state.visible = m.units.map(() => true);
  $('ve').value = state.ve;
  const out = () => {
    $('veOut').textContent = state.ve + '×';
    $('cutEOut').textContent = Math.round(state.cutE * 100) + '%';
    $('cutNOut').textContent = Math.round(state.cutN * 100) + '%';
    document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));
  };
  out();
  $('ve').addEventListener('input', (e) => { state.ve = +e.target.value; out(); queueRebuild(); });
  $('cutE').addEventListener('input', (e) => { state.cutE = +e.target.value; out(); queueRebuild(); });
  $('cutN').addEventListener('input', (e) => { state.cutN = +e.target.value; out(); queueRebuild(); });
  document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => { state.mode = b.dataset.mode; out(); queueRebuild(); }));
  // units that occur in the model, youngest first (units are listed oldest first)
  const present = new Uint8Array(m.units.length);
  for (let i = 0; i < pack.labels.length; i++) { const v = pack.labels[i]; if (v >= 0) present[v] = 1; }
  const box = $('units');
  m.units.map((u, k) => ({ u, k })).filter((x) => present[x.k]).reverse().forEach(({ u, k }) => {
    const b = document.createElement('button');
    b.innerHTML = '<i></i>'; b.querySelector('i').style.background = u.color; b.append(u.name);
    b.title = 'Show or hide ' + u.name;
    b.addEventListener('click', () => { state.visible[k] = !state.visible[k]; b.classList.toggle('off', !state.visible[k]); queueRebuild(); });
    box.appendChild(b);
  });
  $('toggle').addEventListener('click', () => setPanelMin(!$('panel').classList.contains('min')));
}
function setPanelMin(min) { $('panel').classList.toggle('min', min); $('toggle').textContent = min ? '▴ more controls' : '▾ fewer controls'; }

function showHud(on) {
  $('start').hidden = on; $('start').style.display = on ? 'none' : '';
  $('hud').hidden = !on; $('panel').hidden = !on;
}

// ---------------------------------------------------------------- AR (camera + image tracking)
async function startAR() {
  $('goAR').disabled = true; $('sub').textContent = 'Loading the image tracker…'; $('sub').classList.remove('err');
  let MindARThree;
  try { ({ MindARThree } = await import(MINDAR_THREE)); }
  catch (e) { fail('Could not load the image tracker (needs the internet once): ' + e.message); $('goAR').disabled = false; return; }
  const mindar = new MindARThree({
    container: $('stage'), imageTargetSrc: pack.targetUrl, maxTrack: 1,
    filterMinCF: 0.0001, filterBeta: 0.001, warmupTolerance: 3, missTolerance: 8, uiScanning: 'no', uiLoading: 'yes'
  });
  const { renderer, scene, camera } = mindar;
  renderer.outputEncoding = THREE.LinearEncoding; // colours as in the modeller
  root = makeRoot(false);
  rebuild();
  const anchor = mindar.addAnchor(0);
  anchor.group.add(root);
  anchor.onTargetFound = () => { $('track').textContent = 'Map found'; $('track').classList.add('on'); };
  anchor.onTargetLost = () => { $('track').textContent = 'Looking for the map…'; $('track').classList.remove('on'); };
  showHud(true);
  setPanelMin(true); // keep the camera picture clear; ▴ opens the controls
  $('sub').textContent = 'Ready.';
  try { await mindar.start(); }
  catch (e) { showHud(false); fail('The camera did not start: ' + (e && e.message ? e.message : 'permission denied or no camera') + '. The page needs https:// and camera permission.'); $('goAR').disabled = false; return; }
  renderer.setAnimationLoop(() => renderer.render(scene, camera));
  running = { stop: () => { renderer.setAnimationLoop(null); mindar.stop(); renderer.domElement.remove(); $('stage').innerHTML = ''; } };
  window.__gbarMindar = mindar;
}

// ---------------------------------------------------------------- 3-D preview without camera
function startPreview() {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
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
  renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });
  $('track').textContent = '3D view'; $('track').classList.add('on');
  showHud(true);
  running = { stop: () => { renderer.setAnimationLoop(null); removeEventListener('resize', resize); controls.dispose(); renderer.dispose(); $('stage').innerHTML = ''; } };
}

$('exit').addEventListener('click', () => { if (running) running.stop(); running = null; root = null; showHud(false); $('goAR').disabled = false; $('sub').textContent = 'Ready.'; });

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
  $('goAR').disabled = false; $('goPreview').disabled = false;
  $('goAR').addEventListener('click', startAR);
  $('goPreview').addEventListener('click', () => { $('goPreview').disabled = true; startPreview(); setTimeout(() => { $('goPreview').disabled = false; }, 500); });
  window.__gbarPack = pack;
})();
