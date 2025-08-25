import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

// -------------------------
// Scene globals
// -------------------------
let scene, camera, renderer, controls;
let proteinPoints, waterPoints, bondLines, cartoonMesh, cubeMesh, boxEdges;
let protGeom, watGeom, bondGeom, cartoonGeom;
let protMat,  watMat,  bondMat,  cartoonMat, cubeMat, boxEdgeMat;
let tooltip, viewerEl;

// -------------------------
// Job/data caches
// -------------------------
let jobId = null, numFrames = 1, numAtoms = 0;
let metaAtoms = [];                         // atom metadata from backend
let bondsAll = [];                          // [ [a,b], ... ] for protein
let selIndices = { both: [], protein: [], water: [] };
let waterMask = null;                       // Uint8Array water mask by atom index
const frameCache = new Map();               // frame -> Float32Array coords

// -------------------------
// Simulation box cache
// -------------------------
let box0 = null;                            // initial box [Lx,Ly,Lz]
let currentBox = null;                      // box for the current frame if available
let boxPlanes = [];                         // clipping planes

// -------------------------
// Control / fetch state
// -------------------------
let isAnimating = false;
let hasEverPlayed = false;
let playInterval = null;
let currentFetchController = null;
let fetchTimeout = null;

// -------------------------
// Auto-fit state
// -------------------------
let autoFitPending = false;
let autoFitForce = false;
let lastFitMaxDim = 0;
let lastFitCenter = new THREE.Vector3();

// -------------------------
// Picking / tooltip state
// -------------------------
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
let lastPickId = null;

// hover delay
let hoverTimer = null;
const HOVER_DELAY_MS = 80;
let lastPointer = { x: 0, y: 0 };

// tooltip data mirrors buffers
let protTooltipData = [];
let watTooltipData  = [];

// KD picking (for stick/cartoon)
let lastPosP = null, lastPosW = null;
let kdProt = null, kdWat = null, kdDirty = true;

// Fit tuning
const FIT_PADDING = 1.35;

// Fetch sequencing guard (avoid stale responses)
let fetchSeq = 0;

// Controlled refresh flag (skip cleanup when we are intentionally reloading)
let resumeReloadPending = false;

// -------------------------
// Helpers
// -------------------------
function abortInFlight() { try { currentFetchController?.abort(); } catch {} currentFetchController = null; }
function stopAllActivity() {
  stopAnimation();
  abortInFlight();
  if (fetchTimeout) { clearTimeout(fetchTimeout); fetchTimeout = null; }
}

const circleTexture = (() => {
  const size = 64, c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.beginPath(); ctx.arc(size/2,size/2,size/2,0,Math.PI*2); ctx.fill();
  return new THREE.CanvasTexture(c);
})();

// -------------------------
// Init
// -------------------------
window.onload = init;

async function init() {
  tooltip  = document.getElementById('tooltip');
  viewerEl = document.getElementById('viewer');

  // file labels (store labels so we can restore across controlled reload)
  document.getElementById('pdbFile').addEventListener('change', () => {
    const f = document.getElementById('pdbFile').files[0];
    const name = f?.name || 'No file selected';
    document.getElementById('pdbFileName').textContent = name;
    sessionStorage.setItem('resumePdbName', name);
  });
  document.getElementById('dcdFile').addEventListener('change', () => {
    const f = document.getElementById('dcdFile').files[0];
    const name = f?.name || 'No file selected';
    document.getElementById('dcdFileName').textContent = name;
    sessionStorage.setItem('resumeDcdName', name);
  });

  disableTimeline();

  // Scene
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0xdddddd);

  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 5000);
  camera.position.set(0, 0, 200);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.autoClear = true; // always clear so nothing lingers
  renderer.localClippingEnabled = true;
  viewerEl.appendChild(renderer.domElement);

  onResize();

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.1;

  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const dir = new THREE.DirectionalLight(0xffffff, 0.7); dir.position.set(1,1,1);
  scene.add(dir);

  // Materials
  protMat = new THREE.PointsMaterial({
    size: parseFloat(document.getElementById('protSize')?.value || '0.6'),
    vertexColors: true, map: circleTexture, alphaTest: 0.5, depthWrite: false, sizeAttenuation: true
  });
  watMat = new THREE.PointsMaterial({
    size: parseFloat(document.getElementById('watSize')?.value || '0.4'),
    vertexColors: true, map: circleTexture, alphaTest: 0.5, depthWrite: false, sizeAttenuation: true
  });
  bondMat    = new THREE.LineBasicMaterial({ color: 0x888888, depthTest: false });
  cartoonMat = new THREE.MeshPhongMaterial({ color: 0xffff55, side: THREE.DoubleSide });
  [protMat, watMat, bondMat, cartoonMat].forEach(m => m.clipIntersection = true);

  cubeMat    = new THREE.MeshBasicMaterial({ color: 0xe0f7ff, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.BackSide });
  boxEdgeMat = new THREE.LineBasicMaterial({ color: 0x000000, depthTest: false, depthWrite: false });

  // UI hooks
  document.getElementById('scale').oninput    = () => { scheduleRenderOnly(); requestAutoFit(true); };
  document.getElementById('protSize').oninput = () => { protMat.size = parseFloat(document.getElementById('protSize').value); scheduleRenderOnly(); };
  document.getElementById('watSize').oninput  = () => { watMat.size  = parseFloat(document.getElementById('watSize').value);  scheduleRenderOnly(); };

  document.getElementById('frameSlider').oninput = () => {
    if (isAnimating) stopAnimation();
    scheduleFetchAndRender();
  };

  // If user changes Show/Rendering AFTER playing, do a controlled full reload with resume
  document.getElementById('sel').onchange = () => {
    if (hasEverPlayed) return beginControlledReload();
    stopAllActivity();
    applyShowImmediate();
    document.getElementById('frameSlider').value = 0;
    scheduleFetchAndRender(); requestAutoFit(true);
  };
  document.getElementById('rendering').addEventListener('change', () => {
    if (hasEverPlayed) return beginControlledReload();
    stopAllActivity();
    hideTooltip();
    applyShowImmediate();
    document.getElementById('frameSlider').value = 0;
    scheduleFetchAndRender(); requestAutoFit(true);
  });

  document.getElementById('uploadBtn').onclick    = () => uploadFiles();
  document.getElementById('loadPdbIdBtn').onclick = loadByPdbId;

  document.getElementById('useBox').onchange   = () => { scheduleRenderOnly(); applyClippingPlanes(); requestAutoFit(true); };
  document.getElementById('wrapBox').onchange  = () => { scheduleFetchAndRender(); requestAutoFit(true); };
  document.getElementById('autoCenter').onchange = () => { scheduleFetchAndRender(); requestAutoFit(true); };
  document.getElementById('clipBox').onchange  = () => { applyClippingPlanes(); scheduleRenderOnly(); requestAutoFit(true); };

  // Play/Pause
  document.getElementById('playBtn').onclick  = startAnimation;
  document.getElementById('pauseBtn').onclick = stopAnimation;

  // Tooltip with 80 ms delay
  renderer.domElement.addEventListener('pointermove', (e) => {
    lastPointer.x = e.clientX; lastPointer.y = e.clientY;
    if (hoverTimer) clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => pickAtPointer(lastPointer.x, lastPointer.y), HOVER_DELAY_MS);
  });
  renderer.domElement.addEventListener('pointerleave', hideTooltip);
  renderer.domElement.addEventListener('pointerdown', hideTooltip);
  renderer.domElement.addEventListener('wheel', hideTooltip, { passive: true });
  controls.addEventListener('start', hideTooltip);

  window.addEventListener('resize', () => { onResize(); scheduleRenderOnly(); });

  // Clean up memmaps when *really* leaving (but not during our controlled reload)
  window.addEventListener('beforeunload', () => {
    if (jobId && !resumeReloadPending) {
      fetch(`http://127.0.0.1:8000/cleanup/${jobId}`, { method: 'POST', keepalive: true });
    }
  });

  // Try to restore after a controlled reload
  await tryResumeIfPending();

  animate();
}

// -------------------------
// Controlled reload + resume
// -------------------------
function beginControlledReload() {
  if (!jobId) return;
  const s = window.sessionStorage;
  s.setItem('resumePending', '1');
  s.setItem('resumeJobId', jobId);
  // Reset to frame 0 to avoid any desync that was previously observed
  s.setItem('resumeFrame', '0');

  // Persist UI we want to keep
  s.setItem('resumeSel', document.getElementById('sel').value);
  s.setItem('resumeRendering', document.getElementById('rendering').value);
  s.setItem('resumeScale', document.getElementById('scale').value);
  s.setItem('resumeProtSize', document.getElementById('protSize').value);
  s.setItem('resumeWatSize', document.getElementById('watSize').value);
  s.setItem('resumeUseBox', document.getElementById('useBox').checked ? '1' : '0');
  s.setItem('resumeWrapBox', document.getElementById('wrapBox').checked ? '1' : '0');
  s.setItem('resumeAutoCenter', document.getElementById('autoCenter').checked ? '1' : '0');
  s.setItem('resumeClipBox', document.getElementById('clipBox').checked ? '1' : '0');

  // Persist file labels (cannot persist actual files; just the names for UI)
  const pdbLabel = document.getElementById('pdbFileName')?.textContent || '';
  const dcdLabel = document.getElementById('dcdFileName')?.textContent || '';
  s.setItem('resumePdbName', pdbLabel);
  s.setItem('resumeDcdName', dcdLabel);

  resumeReloadPending = true; // skip cleanup on beforeunload
  window.location.reload();
}

async function tryResumeIfPending() {
  const s = window.sessionStorage;
  if (s.getItem('resumePending') !== '1') {
    // If we previously saved names (e.g., you chose files before hitting Play), restore labels anyway.
    const savedPdb = s.getItem('resumePdbName');
    const savedDcd = s.getItem('resumeDcdName');
    if (savedPdb) document.getElementById('pdbFileName').textContent = savedPdb;
    if (savedDcd) document.getElementById('dcdFileName').textContent = savedDcd;
    return;
  }

  // clear the flag for next time
  s.removeItem('resumePending');

  const jid = s.getItem('resumeJobId');
  if (!jid) return;

  try {
    jobId = jid;
    // Restore UI first (no change events are fired for property sets)
    const selVal = s.getItem('resumeSel') ?? 'both';
    const modeVal = s.getItem('resumeRendering') ?? 'sphere';
    document.getElementById('sel').value = selVal;
    document.getElementById('rendering').value = modeVal;
    document.getElementById('scale').value = s.getItem('resumeScale') ?? '1.0';
    document.getElementById('protSize').value = s.getItem('resumeProtSize') ?? '0.6';
    document.getElementById('watSize').value  = s.getItem('resumeWatSize')  ?? '0.4';
    document.getElementById('useBox').checked = (s.getItem('resumeUseBox') === '1');
    document.getElementById('wrapBox').checked = (s.getItem('resumeWrapBox') === '1');
    document.getElementById('autoCenter').checked = (s.getItem('resumeAutoCenter') === '1');
    document.getElementById('clipBox').checked = (s.getItem('resumeClipBox') === '1');

    // Restore file-name labels for UI
    const savedPdb = s.getItem('resumePdbName');
    const savedDcd = s.getItem('resumeDcdName');
    if (savedPdb) document.getElementById('pdbFileName').textContent = savedPdb;
    if (savedDcd) document.getElementById('dcdFileName').textContent = savedDcd;

    // Re-fetch meta
    const mRes = await fetch(`http://127.0.0.1:8000/meta/${jobId}`);
    if (!mRes.ok) throw new Error('Failed to resume job (meta)');
    const meta = await mRes.json();

    numFrames = meta.num_frames; numAtoms = meta.num_atoms;
    metaAtoms = meta.atoms; bondsAll = meta.bonds.map(({a,b}) => [a,b]);
    selIndices = meta.sel;
    box0 = meta.box0 || null; currentBox = box0;

    const slider = document.getElementById('frameSlider');
    slider.max = Math.max(0, numFrames - 1);
    slider.value = parseInt(s.getItem('resumeFrame') ?? '0', 10) || 0;
    slider.disabled = numFrames <= 1;
    document.getElementById('playBtn').disabled = numFrames <= 1;
    document.getElementById('pauseBtn').disabled = true;

    frameCache.clear();
    resetSceneObjects();
    requestAutoFit(true);
    await fetchAndRender(false);
    hasEverPlayed = false; // back to "pre-play" state after a clean refresh
  } catch (e) {
    console.error('Resume failed, starting clean:', e);
    // Fall back to a clean state if resume fails
    jobId = null;
    frameCache.clear();
    resetSceneObjects();
  }
}

// -------------------------
// Layout & animation loop
// -------------------------
function requestAutoFit(force=false){ autoFitPending = true; autoFitForce = autoFitForce || !!force; }

function disableTimeline() {
  document.getElementById('frameSlider').disabled = true;
  document.getElementById('playBtn').disabled = true;
  document.getElementById('pauseBtn').disabled = true;
}

function onResize() {
  const w = viewerEl.clientWidth;
  const h = viewerEl.clientHeight;
  renderer.setSize(w, h);
  camera.aspect = Math.max(1e-6, w / Math.max(1, h));
  camera.updateProjectionMatrix();
}

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
}

// -------------------------
// Show/Rendering immediate clear (pre-play path)
// -------------------------
function applyShowImmediate() {
  const sel = (document.getElementById('sel').value || 'both').toLowerCase();
  const wantProt = (sel === 'protein' || sel === 'both');
  const wantWat  = (sel === 'water'   || sel === 'both');

  if (!wantWat && waterPoints) {
    scene.remove(waterPoints); waterPoints.geometry.dispose();
    waterPoints = null; watGeom = null;
  }
  if (!wantProt) {
    if (proteinPoints){ scene.remove(proteinPoints); proteinPoints.geometry.dispose(); proteinPoints = null; protGeom = null; }
    if (bondLines){     scene.remove(bondLines);     bondLines.geometry.dispose();     bondLines     = null; bondGeom = null; }
    if (cartoonMesh){   scene.remove(cartoonMesh);   cartoonMesh.geometry.dispose();   cartoonMesh   = null; cartoonGeom = null; }
  }

  renderer.clear(true, true, true);
  renderer.render(scene, camera);
}

// -------------------------
// Upload / cleanup
// -------------------------
async function cleanupJob() {
  if (!jobId) return;
  try { await fetch(`http://127.0.0.1:8000/cleanup/${jobId}`, { method: 'DELETE' }); } catch {}
  frameCache.clear();
  metaAtoms = []; bondsAll = []; selIndices = { both: [], protein: [], water: [] };
  waterMask = null; jobId = null; box0 = null; currentBox = null; boxPlanes = [];
  applyClippingPlanes();
}

async function loadByPdbId() {
  const id = document.getElementById('pdbIdInput').value.trim().toUpperCase();
  if (!id) return alert('Please enter a PDB ID');
  try {
    const res = await fetch(`https://files.rcsb.org/download/${id}.pdb`);
    if (!res.ok) throw new Error(`PDB "${id}" not found`);
    const text = await res.text();
    const blob = new Blob([text], { type: 'chemical/x-pdb' });
    // Update label + session storage even though the input wasn't used
    const displayName = `${id}.pdb`;
    document.getElementById('pdbFileName').textContent = displayName;
    sessionStorage.setItem('resumePdbName', displayName);
    await uploadFiles(new File([blob], displayName));
  } catch (e) {
    alert(`Failed to load PDB ID "${id}": ${e.message}`); console.error(e);
  }
}

async function uploadFiles(pdbOverride = null) {
  if (jobId) await cleanupJob();

  const pdbFile = pdbOverride || document.getElementById('pdbFile').files[0] || null;
  const dcdFile = document.getElementById('dcdFile').files[0] || null;

  disableTimeline();
  stopAllActivity();

  if (pdbFile && !pdbFile.name.toLowerCase().endsWith('.pdb')) return alert('Please select .pdb');
  if (dcdFile && !dcdFile.name.toLowerCase().endsWith('.dcd')) return alert('Please select .dcd');

  const fd = new FormData();
  if (pdbFile) fd.append('pdb', pdbFile);
  if (dcdFile) fd.append('dcd', dcdFile);

  try {
    const res = await fetch('http://127.0.0.1:8000/upload', { method: 'POST', body: fd });
    if (!res.ok) throw new Error('Upload failed');
    const { job_id } = await res.json();
    jobId = job_id;

    // also persist job id so an accidental refresh can resume
    sessionStorage.setItem('resumeJobId', jobId);

    const mRes = await fetch(`http://127.0.0.1:8000/meta/${jobId}`);
    if (!mRes.ok) throw new Error('Meta fetch failed');
    const meta = await mRes.json();

    numFrames = meta.num_frames; numAtoms = meta.num_atoms;
    metaAtoms = meta.atoms; bondsAll = meta.bonds.map(({a,b}) => [a,b]);
    selIndices = meta.sel;
    box0 = meta.box0 || null; currentBox = box0;

    waterMask = new Uint8Array(numAtoms);
    const waterIdx = new Set(selIndices.water);
    for (let i=0;i<numAtoms;i++) waterMask[i] = waterIdx.has(i) ? 1 : 0;

    const slider = document.getElementById('frameSlider');
    slider.max = numFrames - 1; slider.value = 0; slider.disabled = numFrames <= 1;
    document.getElementById('playBtn').disabled = numFrames <= 1;
    document.getElementById('pauseBtn').disabled = true;

    frameCache.clear();
    resetSceneObjects();

    requestAutoFit(true);
    await fetchAndRender(false);
  } catch (e) {
    console.error(e); alert(e.message);
  }
}

function resetSceneObjects() {
  [proteinPoints, waterPoints, bondLines, cartoonMesh, cubeMesh, boxEdges].forEach(o => { if (o) scene.remove(o); });
  proteinPoints = waterPoints = bondLines = cartoonMesh = cubeMesh = boxEdges = null;
  protGeom = watGeom = bondGeom = cartoonGeom = null;
}

// -------------------------
// Fetch / render
// -------------------------
function scheduleFetchAndRender() {
  if (fetchTimeout) clearTimeout(fetchTimeout);
  fetchTimeout = setTimeout(() => fetchAndRender(false), 50);
}
function scheduleRenderOnly() {
  if (fetchTimeout) clearTimeout(fetchTimeout);
  fetchTimeout = setTimeout(() => renderFromCacheOnly(), 30);
}

async function getFrameCoords(frame) {
  if (frameCache.has(frame)) return frameCache.get(frame);

  abortInFlight();
  currentFetchController = new AbortController();

  const res = await fetch(`http://127.0.0.1:8000/coords/${jobId}?frame=${frame}`, { signal: currentFetchController.signal });
  if (!res.ok) throw new Error('coords fetch failed');
  const buf = await res.arrayBuffer();
  const floats = new Float32Array(buf);
  frameCache.set(frame, floats);

  const xbox = res.headers.get('X-Box');
  if (xbox) {
    const parts = xbox.split(',').map(Number);
    if (parts.length >= 3 && parts.every(Number.isFinite)) currentBox = parts;
  }

  return floats;
}

async function prefetchFrames(startFrame, count = 8) {
  for (let i = 0; i < count; i++) {
    const f = (startFrame + i) % numFrames;
    if (!frameCache.has(f)) {
      try {
        const res = await fetch(`http://127.0.0.1:8000/coords/${jobId}?frame=${f}`);
        if (res.ok) {
          const buf = await res.arrayBuffer();
          frameCache.set(f, new Float32Array(buf));
          const xbox = res.headers.get('X-Box');
          if (xbox && !currentBox) {
            const parts = xbox.split(',').map(Number);
            if (parts.length >= 3 && parts.every(Number.isFinite)) currentBox = parts;
          }
        }
      } catch {}
    }
  }
}

async function fetchAndRender(isAnim = false) {
  if (isAnim && !isAnimating) return;

  const mySeq = ++fetchSeq;

  const frame = parseInt(document.getElementById('frameSlider').value, 10);
  let coordsF32;
  try {
    coordsF32 = await getFrameCoords(frame);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error(err); return;
  }
  if (isAnim && !isAnimating) return;
  if (mySeq !== fetchSeq) return; // stale response

  renderFromCoords(coordsF32);

  if (autoFitPending) { frameCameraSmart(autoFitForce); autoFitPending = false; autoFitForce = false; }
  if (isAnimating) prefetchFrames((frame + 1) % numFrames, 8);
}

function renderFromCacheOnly() {
  const frame = parseInt(document.getElementById('frameSlider').value, 10);
  const coordsF32 = frameCache.get(frame);
  if (!coordsF32) { fetchAndRender(false); return; }
  renderFromCoords(coordsF32);
  if (autoFitPending) { frameCameraSmart(autoFitForce); autoFitPending = false; autoFitForce = false; }
}

// -------------------------
// Center / wrap helper
// -------------------------
function maybeWrapAndCenter(pos, keepFullIdx) {
  const wrap = document.getElementById('wrapBox').checked;
  const autoC = document.getElementById('autoCenter').checked;

  let cx = 0, cy = 0, cz = 0, count = keepFullIdx.length;
  if (autoC && count > 0) {
    for (let i=0;i<count;i++){
      const ai = keepFullIdx[i]*3;
      cx += pos[ai]; cy += pos[ai+1]; cz += pos[ai+2];
    }
    cx/=count; cy/=count; cz/=count;
  }

  if (wrap && currentBox && currentBox.length >= 3) {
    const Lx = currentBox[0], Ly = currentBox[1], Lz = currentBox[2];
    const half = [Lx/2, Ly/2, Lz/2];
    for (let i=0;i<pos.length;i+=3){
      let x = pos[i]-cx, y = pos[i+1]-cy, z = pos[i+2]-cz;
      x = ((x + half[0]) % Lx + Lx) % Lx - half[0];
      y = ((y + half[1]) % Ly + Ly) % Ly - half[1];
      z = ((z + half[2]) % Lz + Lz) % Lz - half[2];
      pos[i]=x; pos[i+1]=y; pos[i+2]=z;
    }
    return [0,0,0];
  }

  if (autoC) {
    for (let i=0;i<pos.length;i+=3){ pos[i]-=cx; pos[i+1]-=cy; pos[i+2]-=cz; }
    return [0,0,0];
  }
  return null;
}

// -------------------------
// Main render
// -------------------------
function renderFromCoords(coordsF32) {
  const sel = (document.getElementById('sel').value || 'both').toLowerCase();
  const scale = parseFloat(document.getElementById('scale').value) || 1.0;
  const mode = document.getElementById('rendering').value;
  const useBox = document.getElementById('useBox').checked;

  const includeProt = (sel === 'protein' || sel === 'both');
  const includeWat  = (sel === 'water'   || sel === 'both');

  const keepProt = includeProt ? selIndices.protein : [];
  const keepWat  = includeWat  ? selIndices.water   : [];
  const Mp = keepProt.length, Mw = keepWat.length;

  const full = new Float32Array(coordsF32.length);
  for (let i=0;i<coordsF32.length;i++) full[i] = coordsF32[i]*scale;

  maybeWrapAndCenter(full, keepProt.concat(keepWat));

  // Split & color
  const posP = new Float32Array(Mp*3), colP = new Float32Array(Mp*3);
  protTooltipData = new Array(Mp);
  for (let i=0;i<Mp;i++){
    const ai = keepProt[i]*3; posP.set([full[ai],full[ai+1],full[ai+2]], i*3);
    colP.set([1,0,0], i*3); protTooltipData[i] = metaAtoms[keepProt[i]];
  }
  const posW = new Float32Array(Mw*3), colW = new Float32Array(Mw*3);
  watTooltipData = new Array(Mw);
  for (let i=0;i<Mw;i++){
    const ai = keepWat[i]*3; posW.set([full[ai],full[ai+1],full[ai+2]], i*3);
    colW.set([0,0,1], i*3); watTooltipData[i] = metaAtoms[keepWat[i]];
  }

  // Bonds only for protein
  const idxMapProt = new Map(); for (let i=0;i<Mp;i++) idxMapProt.set(keepProt[i], i);
  const selBonds = [];
  for (let k=0;k<bondsAll.length;k++){
    const [a,b] = bondsAll[k]; const ia = idxMapProt.get(a), ib = idxMapProt.get(b);
    if (ia!==undefined && ib!==undefined) selBonds.push([ia,ib]);
  }
  const bpos = new Float32Array(selBonds.length*6);
  for (let i=0;i<selBonds.length;i++){
    const [ia,ib] = selBonds[i]; const a3=ia*3,b3=ib*3;
    bpos.set([posP[a3],posP[a3+1],posP[a3+2],posP[b3],posP[b3+1],posP[b3+2]], i*6);
  }

  // Cartoon (simple CA spline)
  const caPts = [];
  for (let i=0;i<Mp;i++){
    const a = protTooltipData[i];
    if (a?.name === 'CA'){
      const j=i*3; caPts.push(new THREE.Vector3(posP[j],posP[j+1],posP[j+2]));
    }
  }

  // Build / update objects
  if (!proteinPoints && (Mp>0 || Mw>0)){
    if (Mp>0){
      protGeom = new THREE.BufferGeometry();
      protGeom.setAttribute('position', new THREE.BufferAttribute(posP,3));
      protGeom.setAttribute('color',    new THREE.BufferAttribute(colP,3));
      protGeom.computeBoundingSphere();
      proteinPoints = new THREE.Points(protGeom, protMat);
      scene.add(proteinPoints);
    }
    if (Mw>0){
      watGeom = new THREE.BufferGeometry();
      watGeom.setAttribute('position', new THREE.BufferAttribute(posW,3));
      watGeom.setAttribute('color',    new THREE.BufferAttribute(colW,3));
      watGeom.computeBoundingSphere();
      waterPoints = new THREE.Points(watGeom, watMat);
      scene.add(waterPoints);
    }
    bondGeom = new THREE.BufferGeometry();
    bondGeom.setAttribute('position', new THREE.BufferAttribute(bpos,3));
    bondLines = new THREE.LineSegments(bondGeom, bondMat); scene.add(bondLines);

    const tube = caPts.length>1 ? new THREE.TubeGeometry(new THREE.CatmullRomCurve3(caPts), Math.max(2,caPts.length*5), 0.5, 8, false) : new THREE.BufferGeometry();
    cartoonGeom = tube;
    cartoonMesh = new THREE.Mesh(cartoonGeom, cartoonMat); scene.add(cartoonMesh);
  } else {
    if (Mp>0){
      if (!proteinPoints){
        protGeom = new THREE.BufferGeometry();
        protGeom.setAttribute('position', new THREE.BufferAttribute(posP,3));
        protGeom.setAttribute('color',    new THREE.BufferAttribute(colP,3));
        protGeom.computeBoundingSphere();
        proteinPoints = new THREE.Points(protGeom, protMat); scene.add(proteinPoints);
      } else {
        protGeom.setAttribute('position', new THREE.BufferAttribute(posP,3));
        protGeom.setAttribute('color',    new THREE.BufferAttribute(colP,3));
        protGeom.attributes.position.needsUpdate = true;
        protGeom.attributes.color.needsUpdate = true;
        protGeom.computeBoundingSphere();
      }
    } else if (proteinPoints){
      scene.remove(proteinPoints); proteinPoints.geometry.dispose(); proteinPoints = null; protGeom = null;
    }

    if (Mw>0){
      if (!waterPoints){
        watGeom = new THREE.BufferGeometry();
        watGeom.setAttribute('position', new THREE.BufferAttribute(posW,3));
        watGeom.setAttribute('color',    new THREE.BufferAttribute(colW,3));
        watGeom.computeBoundingSphere();
        waterPoints = new THREE.Points(watGeom, watMat); scene.add(waterPoints);
      } else {
        watGeom.setAttribute('position', new THREE.BufferAttribute(posW,3));
        watGeom.setAttribute('color',    new THREE.BufferAttribute(colW,3));
        watGeom.attributes.position.needsUpdate = true;
        watGeom.attributes.color.needsUpdate = true;
        watGeom.computeBoundingSphere();
      }
    } else if (waterPoints){
      scene.remove(waterPoints); waterPoints.geometry.dispose(); waterPoints = null; watGeom = null;
    }

    if (!bondLines){
      bondGeom = new THREE.BufferGeometry();
      bondGeom.setAttribute('position', new THREE.BufferAttribute(bpos,3));
      bondLines = new THREE.LineSegments(bondGeom, bondMat); scene.add(bondLines);
    } else {
      bondGeom.setAttribute('position', new THREE.BufferAttribute(bpos,3));
      bondGeom.attributes.position.needsUpdate = true;
    }

    if (!cartoonMesh){
      cartoonGeom = caPts.length>1 ? new THREE.TubeGeometry(new THREE.CatmullRomCurve3(caPts), Math.max(2,caPts.length*5), 0.5, 8, false) : new THREE.BufferGeometry();
      cartoonMesh = new THREE.Mesh(cartoonGeom, cartoonMat); scene.add(cartoonMesh);
    } else {
      cartoonMesh.geometry.dispose();
      cartoonMesh.geometry = caPts.length>1 ? new THREE.TubeGeometry(new THREE.CatmullRomCurve3(caPts), Math.max(2,caPts.length*5), 0.5, 8, false) : new THREE.BufferGeometry();
    }
  }

  // Apply visibility by Show + Rendering
  updateVisibility();

  // Box / clipping setup and camera fit basis
  const cubeBox = new THREE.Box3();
  if (useBox && (currentBox || box0)) {
    const bx = (currentBox || box0);
    const Lx = bx[0], Ly = bx[1], Lz = bx[2];
    const min = new THREE.Vector3(-Lx/2, -Ly/2, -Lz/2);
    const max = new THREE.Vector3( Lx/2,  Ly/2,  Lz/2);
    cubeBox.min.copy(min); cubeBox.max.copy(max);
    drawBoxFromMinMax(min, max);
  } else {
    // Expand only by visible objects (hidden waters must not affect fit)
    const targets = [];
    if (proteinPoints && proteinPoints.visible) targets.push(proteinPoints);
    if (waterPoints   && waterPoints.visible)   targets.push(waterPoints);
    if (bondLines     && bondLines.visible)     targets.push(bondLines);
    if (cartoonMesh   && cartoonMesh.visible)   targets.push(cartoonMesh);
    targets.forEach(o => cubeBox.expandByObject(o));
    const min = cubeBox.min.clone(), max = cubeBox.max.clone();
    if (!isFinite(min.x) || !isFinite(max.x)) { min.set(-1,-1,-1); max.set(1,1,1); }
    drawBoxFromMinMax(min, max);
  }

  // Save positions for KD picking
  lastPosP = posP; lastPosW = posW; kdDirty = true;
}

function computePlanesFromMinMax(min, max){
  return [
    new THREE.Plane(new THREE.Vector3( 1, 0, 0), -min.x),
    new THREE.Plane(new THREE.Vector3(-1, 0, 0),  max.x),
    new THREE.Plane(new THREE.Vector3( 0, 1, 0), -min.y),
    new THREE.Plane(new THREE.Vector3( 0,-1, 0),  max.y),
    new THREE.Plane(new THREE.Vector3( 0, 0, 1), -min.z),
    new THREE.Plane(new THREE.Vector3( 0, 0,-1),  max.z),
  ];
}

function applyClippingPlanes(){
  const clipEnabled = document.getElementById('clipBox').checked;
  const useBox = document.getElementById('useBox').checked;
  const planes = clipEnabled ? boxPlanes : null;
  [protMat, watMat, bondMat, cartoonMat].forEach(m => { if (m) m.clippingPlanes = planes; });
  renderer.localClippingEnabled = !!planes && (useBox || boxPlanes.length>0);
}

function drawBoxFromMinMax(min, max){
  const size = new THREE.Vector3().subVectors(max, min);
  const center = new THREE.Vector3().addVectors(max, min).multiplyScalar(0.5);

  if (!cubeMesh){
    cubeMesh = new THREE.Mesh(new THREE.BoxGeometry(1,1,1), cubeMat); scene.add(cubeMesh);
  }
  if (!boxEdges){
    boxEdges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1,1,1)), boxEdgeMat);
    scene.add(boxEdges);
  }
  cubeMesh.scale.set(size.x, size.y, size.z);
  cubeMesh.position.copy(center);

  boxEdges.geometry.dispose();
  boxEdges.geometry = new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z));
  boxEdges.position.copy(center);

  boxPlanes = computePlanesFromMinMax(min, max);
  applyClippingPlanes();
}

// -------------------------
// Camera fit
// -------------------------
function fitDistanceForBox(size) {
  const fov = THREE.MathUtils.degToRad(camera.fov);
  const fitHeight = (size.y / 2) / Math.tan(fov / 2);
  const fitWidth  = (size.x / 2) / Math.tan(fov / 2) / camera.aspect;
  const dist = Math.max(fitHeight, fitWidth);
  return (dist + size.z * 0.5) * FIT_PADDING;
}

function frameCameraSmart(force=false){
  const clip = document.getElementById('clipBox').checked;

  const boxCube = (boxEdges || cubeMesh) ? new THREE.Box3().setFromObject(boxEdges || cubeMesh) : new THREE.Box3();
  const boxGeom = new THREE.Box3();
  if (proteinPoints && proteinPoints.visible) boxGeom.expandByObject(proteinPoints);
  if (waterPoints   && waterPoints.visible)   boxGeom.expandByObject(waterPoints);
  if (bondLines     && bondLines.visible)     boxGeom.expandByObject(bondLines);
  if (cartoonMesh   && cartoonMesh.visible)   boxGeom.expandByObject(cartoonMesh);

  const target = new THREE.Box3();
  if (clip || !isFinite(boxGeom.min.x)) target.copy(boxCube); else target.copy(boxCube).union(boxGeom);

  const size = new THREE.Vector3(), center = new THREE.Vector3();
  target.getSize(size); target.getCenter(center);

  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const deltaDim = lastFitMaxDim ? Math.abs(maxDim - lastFitMaxDim) / lastFitMaxDim : 1;
  const deltaCenter = lastFitMaxDim ? center.clone().sub(lastFitCenter).length() / lastFitMaxDim : 1;
  if (!force && deltaDim < 0.10 && deltaCenter < 0.10) return;

  controls.target.copy(center);

  const dist = Math.max(2, fitDistanceForBox(size));
  const dir = new THREE.Vector3(0,0,1);
  camera.position.copy(center.clone().add(dir.multiplyScalar(dist)));
  camera.near = Math.max(0.1, dist * 0.02);
  camera.far  = dist * 10 + size.length();
  camera.updateProjectionMatrix();
  controls.update();

  lastFitMaxDim = maxDim;
  lastFitCenter.copy(center);
}

function updateVisibility(){
  const mode = document.getElementById('rendering').value;
  const sel  = (document.getElementById('sel').value || 'both').toLowerCase();

  const showProt = (sel === 'protein' || sel === 'both');
  const showWat  = (sel === 'water'   || sel === 'both');

  if (proteinPoints) proteinPoints.visible = (mode === 'sphere')   && showProt;
  if (waterPoints)   waterPoints.visible   = (mode === 'sphere')   && showWat;
  if (bondLines)     bondLines.visible     = (mode === 'stick')    && showProt;   // protein-only
  if (cartoonMesh)   cartoonMesh.visible   = (mode === 'cartoon')  && showProt;   // protein-only
  if (cubeMesh)      cubeMesh.visible      = true;
  if (boxEdges)      boxEdges.visible      = true;
}

// -------------------------
// Tooltip & picking
// -------------------------
function worldThresholdForPixels(px) {
  const dist = camera.position.distanceTo(controls.target);
  const worldPerPx = 2 * dist * Math.tan((camera.fov * Math.PI/180) / 2) / renderer.domElement.clientHeight;
  return Math.max(0.0001, px * worldPerPx);
}

function hideTooltip(){
  if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
  lastPickId = null;
  tooltip.style.display = 'none';
}

// KD helpers
function buildKDTree(positions) {
  if (!positions || positions.length === 0) return null;
  const n = positions.length / 3;
  const idx = new Array(n);
  for (let i=0;i<n;i++) idx[i]=i;

  function build(start, end, depth){
    if (start >= end) return null;
    const axis = depth % 3;
    const mid = (start + end) >> 1;
    idx.slice(start, end).sort((a,b)=>positions[a*3+axis]-positions[b*3+axis])
      .forEach((v,i)=>{ idx[start+i]=v; });
    return { i: idx[mid], axis, left: build(start, mid, depth+1), right: build(mid+1, end, depth+1) };
  }
  return build(0, n, 0);
}
function nearestKD(root, positions, qx,qy,qz, best){
  if (!root) return best;
  const i = root.i, a = root.axis;
  const px = positions[i*3], py = positions[i*3+1], pz = positions[i*3+2];
  const dx = qx-px, dy = qy-py, dz = qz-pz;
  const d2 = dx*dx + dy*dy + dz*dz;
  if (d2 < best.d2){ best.d2 = d2; best.i = i; }
  const diff = (a===0? qx-px : a===1? qy-py : qz-pz);
  const first = diff < 0 ? root.left : root.right;
  const second = diff < 0 ? root.right : root.left;
  best = nearestKD(first, positions, qx,qy,qz, best);
  if (diff*diff < best.d2) best = nearestKD(second, positions, qx,qy,qz, best);
  return best;
}
function ensureKD(){
  if (!kdDirty) return;
  kdProt = lastPosP && lastPosP.length ? buildKDTree(lastPosP) : null;
  kdWat  = lastPosW && lastPosW.length ? buildKDTree(lastPosW) : null;
  kdDirty = false;
}

function pickAtPointer(clientX, clientY){
  const mode = document.getElementById('rendering').value;

  const rect = renderer.domElement.getBoundingClientRect();
  pointerNDC.set(((clientX-rect.left)/rect.width)*2-1, -((clientY-rect.top)/rect.height)*2+1);
  raycaster.setFromCamera(pointerNDC, camera);

  let picked = null;

  if (mode === 'sphere') {
    const px = Math.max(protMat?.size || 1, watMat?.size || 1);
    let thr = worldThresholdForPixels(px * 0.6);
    thr = Math.max(thr, 0.5);
    raycaster.params.Points = { threshold: thr };

    let best = null;
    if (proteinPoints && proteinPoints.visible){
      const hitP = raycaster.intersectObject(proteinPoints, false);
      if (hitP.length) best = hitP[0];
    }
    if (waterPoints && waterPoints.visible){
      const hitW = raycaster.intersectObject(waterPoints, false);
      if (hitW.length && (!best || hitW[0].distance < best.distance)) best = hitW[0];
    }
    if (best){
      const datum = best.object === proteinPoints ? protTooltipData[best.index]
                  : best.object === waterPoints   ? watTooltipData[best.index] : null;
      if (datum) picked = { datum, clientX, clientY };
    }
  } else {
    // stick/cartoon: nearest atom using simple KD
    ensureKD();
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      camera.getWorldDirection(new THREE.Vector3()),
      controls.target.clone()
    );
    const hit = new THREE.Vector3();
    if (!raycaster.ray.intersectPlane(plane, hit)) { hideTooltip(); return; }
    const r = worldThresholdForPixels(10);
    let best = { d2: r*r, i: -1, group: null };
    if (kdProt && lastPosP && lastPosP.length){
      const res = nearestKD(kdProt, lastPosP, hit.x, hit.y, hit.z, { d2: best.d2, i: -1 });
      if (res.i !== -1 && res.d2 <= best.d2) best = { ...res, group: 'prot' };
    }
    if (kdWat && lastPosW && lastPosW.length){
      const res = nearestKD(kdWat, lastPosW, hit.x, hit.y, hit.z, { d2: best.d2, i: -1 });
      if (res.i !== -1 && res.d2 <= best.d2) best = { ...res, group: 'wat' };
    }
    if (best.i !== -1){
      const datum = best.group === 'prot' ? protTooltipData[best.i] : watTooltipData[best.i];
      if (datum) picked = { datum, clientX, clientY };
    }
  }

  if (!picked){ hideTooltip(); return; }

  const pickId = `${picked.datum.serial}-${picked.datum.name}`;
  if (pickId !== lastPickId){
    tooltip.textContent = `#${picked.datum.serial} ${picked.datum.element} ${picked.datum.resname}`;
    lastPickId = pickId;
  }

  // position tooltip (avoid viewport edges)
  const pad = 10;
  const r = renderer.domElement.getBoundingClientRect();
  const tw = tooltip.offsetWidth || 140, th = tooltip.offsetHeight || 18;
  const vw = r.width, vh = r.height;
  let x = (picked.clientX - r.left) + pad;
  let y = (picked.clientY - r.top)  + pad;
  if (x + tw + pad > vw) x = (picked.clientX - r.left) - tw - pad;
  if (y + th + pad > vh) y = (picked.clientY - r.top)  - th - pad;

  tooltip.style.left = `${x}px`;
  tooltip.style.top  = `${y}px`;
  tooltip.style.display = 'block';
}

// -------------------------
// Animation controls
// -------------------------
function startAnimation(){
  if (isAnimating) return;
  hideTooltip();
  abortInFlight();
  isAnimating = true;
  hasEverPlayed = true; // mark that we played at least once
  document.getElementById('playBtn').disabled = true;
  document.getElementById('pauseBtn').disabled = false;

  const s = document.getElementById('frameSlider');
  playInterval = setInterval(() => {
    // abort any pending fetch so only one applies next
    if (currentFetchController) { try { currentFetchController.abort(); } catch {} }
    s.value = ((+s.value + 1) % numFrames);
    fetchAndRender(true);
  }, 200);

  const current = parseInt(s.value, 10);
  prefetchFrames((current + 1) % numFrames, 10);
}

function stopAnimation(){
  isAnimating = false;
  if (playInterval){ clearInterval(playInterval); playInterval=null; }
  if (fetchTimeout){ clearTimeout(fetchTimeout); fetchTimeout=null; }
  if (currentFetchController){ currentFetchController.abort(); currentFetchController=null; }
  document.getElementById('playBtn').disabled = false;
  document.getElementById('pauseBtn').disabled = true;
}
