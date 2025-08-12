// app.js

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

// Cached scene objects and geometries
let scene, camera, renderer, controls;
let atomPoints, waterPoints, bondLines, cartoonMesh, cubeMesh, boundingBoxHelper;
let atomGeom, waterGeom, bondGeom, cartoonGeom;
let atomMat, waterMat, bondMat, cartoonMat, cubeMat, boxEdgeMat;
let atomData = [];
let firstRender = true;
let playInterval = null;
let jobId = null, numFrames = 1;
let tooltip, tooltipTimeout;

// --- playback/fetch control ---
let isAnimating = false;
let fetchTimeout = null;
let currentFetchController = null;
// ---------------------------------

// Create circle texture once
function createCircleTexture() {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  ctx.fill();
  return new THREE.CanvasTexture(canvas);
}
const circleTexture = createCircleTexture();

window.onload = init;

function init() {
  // Tooltip
  tooltip = document.getElementById('tooltip');

  // Hook file selectors
  document.getElementById('pdbFile').addEventListener('change', () => {
    const f = document.getElementById('pdbFile').files[0];
    document.getElementById('pdbFileName').textContent = f?.name || 'No file selected';
  });
  document.getElementById('dcdFile').addEventListener('change', () => {
    const f = document.getElementById('dcdFile').files[0];
    document.getElementById('dcdFileName').textContent = f?.name || 'No file selected';
  });

  // Disable controls until upload
  document.getElementById('frameSlider').disabled = true;
  document.getElementById('playBtn').disabled = true;
  document.getElementById('pauseBtn').disabled = true;

  // Mode selector
  //document.getElementById('rendering').addEventListener('change', updateVisibility);

  // Scene setup
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0xdddddd);
  camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
  camera.position.set(0, 0, 50);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  document.getElementById('viewer').appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.1;

  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const dir = new THREE.DirectionalLight(0xffffff, 0.6);
  dir.position.set(1, 1, 1);
  scene.add(dir);

  // Materials
  atomMat = new THREE.PointsMaterial({
    size: 0.5,
    vertexColors: true,
    map: circleTexture,
    alphaTest: 0.5,
    depthWrite: false,
    sizeAttenuation: true
  });
  waterMat = atomMat.clone();
  bondMat = new THREE.LineBasicMaterial({ color: 0x888888, depthTest: false });
  cartoonMat = new THREE.MeshPhongMaterial({ color: 0xffff55, side: THREE.DoubleSide });
  cubeMat = new THREE.MeshBasicMaterial({
    color: 0xe0f7ff,
    transparent: true,
    opacity: 0.2,
    depthWrite: false,
    side: THREE.BackSide
  });
  boxEdgeMat = new THREE.LineBasicMaterial({ color: 0x000000, depthTest: false, depthWrite: false });

  // UI hooks
  //document.getElementById('uploadBtn').onclick = uploadFiles;
  //document.getElementById('sel').onchange = scheduleFetchAndRender;
  document.getElementById('scale').oninput = scheduleFetchAndRender;
  document.getElementById('frameSlider').oninput = scheduleFetchAndRender;
  document.getElementById('playBtn').onclick = startAnimation;
  document.getElementById('pauseBtn').onclick = stopAnimation;

  // Cache slider and hooks
  const slider = document.getElementById('frameSlider');

  // When the selection (Show) changes, reset slider → fetch first frame
  document.getElementById('sel').onchange = () => {
    slider.value = 0;
    scheduleFetchAndRender();
  };

  // When the rendering mode changes, reset slider → fetch first frame
  document.getElementById('rendering').addEventListener('change', () => {
    slider.value = 0;
    scheduleFetchAndRender();
  });

  // UI hooks
  document.getElementById('uploadBtn').onclick = () => uploadFiles();
  document.getElementById('loadPdbIdBtn').onclick = loadByPdbId;

  renderer.domElement.addEventListener('pointermove', onPointerMove);

  animate();
}

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
}

/**
 * Fetch a .pdb by its RCSB ID, wrap it as a Blob,
 * and hand off to the same upload pipeline.
 */
async function loadByPdbId() {
  const id = document.getElementById('pdbIdInput').value.trim().toUpperCase();
  if (!id) return alert('Please enter a PDB ID');

  try {
    const res = await fetch(`https://files.rcsb.org/download/${id}.pdb`);
    if (!res.ok) throw new Error(`PDB "${id}" not found`);
    const text = await res.text();

    // create a File-like Blob to pass to the uploader
    const blob = new Blob([text], { type: 'chemical/x-pdb' });
    blob.name = `${id}.pdb`;

    // call the same upload routine, but with our blob
    await uploadFiles(new File([blob], blob.name));
  } catch (e) {
    alert(`Failed to load PDB ID "${id}": ${e.message}`);
    console.error(e);
  }
}

async function uploadFiles(pdbOverride = null) {
  const pdbFile = pdbOverride || document.getElementById('pdbFile').files[0] || null;
  const dcdFile = document.getElementById('dcdFile').files[0] || null;

  document.getElementById('frameSlider').disabled = true;
  document.getElementById('playBtn').disabled = true;
  document.getElementById('pauseBtn').disabled = true;

  // validation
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

    const fRes = await fetch(`http://127.0.0.1:8000/frames/${jobId}`);
    const { num_frames } = await fRes.json();
    numFrames = num_frames;

    const slider = document.getElementById('frameSlider');
    slider.max = numFrames - 1;
    slider.value = 0;
    document.getElementById('pauseBtn').disabled = true;
    if (dcdFile) {
      slider.disabled = false;
      document.getElementById('playBtn').disabled = false;
    }
    // initial render
    fetchAndRender(false);
  } catch (e) {
    console.error(e);
  }
}

function scheduleFetchAndRender() {
  if (fetchTimeout) clearTimeout(fetchTimeout);
  fetchTimeout = setTimeout(() => fetchAndRender(false), 100);
}

async function fetchAndRender(isAnim = false) {
  // if called from the animation loop but animation has been stopped, bail
  if (isAnim && !isAnimating) return;

  // abort any in-flight fetch
  if (!isAnim && currentFetchController) {
    currentFetchController.abort();
  }
  currentFetchController = new AbortController();
  const signal = currentFetchController.signal;

  if (!jobId) {
    currentFetchController = null;
    return;
  }

  // grab the raw select-value and lowercase it so our comparisons work
  const rawSel = document.getElementById('sel').value;
  const sel = rawSel.toLowerCase();

  const scale = parseFloat(document.getElementById('scale').value);
  const frame = parseInt(document.getElementById('frameSlider').value, 10);
  const mode = document.getElementById('rendering').value;

  let data;
  try {
    const res = await fetch(
      `http://127.0.0.1:8000/structure/${jobId}?sel=${sel}&scale=${scale}&frame=${frame}`,
      { signal }
    );
    if (!res.ok) throw new Error('structure fetch failed');
    data = await res.json();
  } catch (err) {
    if (err.name === 'AbortError') {
      // expected on pause; silent exit
      return;
    }
    console.error(err);
    return;
  }

  // if paused mid-fetch, don’t overwrite the scene
  if (isAnim && !isAnimating) {
    currentFetchController = null;
    return;
  }

  const { atoms, bonds } = data;
  const isWaterResidue = a => ['HOH', 'WAT', 'TIP3W'].includes(a.resname) || a.segid === 'WT1';

  // 1. Filter atoms up-front:
  const filteredAtoms = atoms.filter(a => {
    if (sel === 'protein') return !isWaterResidue(a);
    if (sel === 'water') return isWaterResidue(a);
    return true;  // both
  });
  atomData = filteredAtoms;

  // --- build positions/colors for only the ones we want to draw ---
  const posA = new Float32Array(filteredAtoms.length * 3);
  const colA = new Float32Array(filteredAtoms.length * 3);
  filteredAtoms.forEach((a, i) => {
    posA.set([a.x, a.y, a.z], i * 3);
    if (sel === 'both') {
      colA.set(isWaterResidue(a) ? [0, 0, 1] : [1, 0, 0], i * 3);
    } else if (sel === 'protein') {
      colA.set([1, 0, 0], i * 3);
    } else {
      colA.set([0, 0, 1], i * 3);
    }
  });

  // rebuild only those bonds whose endpoints survived filtering
  const protBonds = bonds
    .flatMap(b => {
      const ia = filteredAtoms.findIndex(f => f.serial === atoms[b.a].serial);
      const ib = filteredAtoms.findIndex(f => f.serial === atoms[b.b].serial);
      return (ia >= 0 && ib >= 0) ? [{ a: ia, b: ib }] : [];
    });

  const bpos = new Float32Array(protBonds.length * 6);
  protBonds.forEach(({ a, b }, i) => {
    const p1 = filteredAtoms[a], p2 = filteredAtoms[b];
    bpos.set([p1.x, p1.y, p1.z, p2.x, p2.y, p2.z], i * 6);
  });

  //Cartoon backbone only from filtered CA atoms:
  const caPts = filteredAtoms
    .filter(a => a.name === 'CA')
    .map(a => new THREE.Vector3(a.x, a.y, a.z));

  if (firstRender) {
    atomGeom = new THREE.BufferGeometry();
    atomGeom.setAttribute('position', new THREE.BufferAttribute(posA, 3));
    atomGeom.setAttribute('color', new THREE.BufferAttribute(colA, 3));
    atomPoints = new THREE.Points(atomGeom, atomMat);
    scene.add(atomPoints);

    bondGeom = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(bpos, 3));
    bondLines = new THREE.LineSegments(bondGeom, bondMat);
    scene.add(bondLines);

    cartoonGeom = caPts.length > 1
      ? new THREE.TubeGeometry(new THREE.CatmullRomCurve3(caPts), caPts.length * 5, 0.5 * scale, 8, false)
      : new THREE.BufferGeometry();
    cartoonMesh = new THREE.Mesh(cartoonGeom, cartoonMat);
    scene.add(cartoonMesh);

    cubeMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cubeMat);
    boundingBoxHelper = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      boxEdgeMat
    );
    scene.add(cubeMesh, boundingBoxHelper);

    firstRender = false;
  } else {
    atomGeom.attributes.position.array.set(posA);
    atomGeom.attributes.position.needsUpdate = true;
    atomGeom.attributes.color.array.set(colA);
    atomGeom.attributes.color.needsUpdate = true;

    // only draw as many points as we actually have now:
    atomGeom.setDrawRange(0, filteredAtoms.length);

    bondGeom.attributes.position.array.set(bpos);
    bondGeom.attributes.position.needsUpdate = true;

    bondGeom.setDrawRange(0, protBonds.length * 2);
    
    // each bond is two vertices, so draw range = bonds*2
    bondGeom.setDrawRange(0, protBonds.length * 2);

    if (caPts.length > 1) {
      cartoonMesh.geometry.dispose();
      cartoonMesh.geometry = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(caPts), caPts.length * 5, 0.5 * scale, 8, false);
    }
  }

  let target = mode === 'stick'
    ? bondLines
    : mode === 'cartoon'
      ? cartoonMesh
      : atomPoints;
  const box = new THREE.Box3().setFromObject(target);
  const sz = new THREE.Vector3(), ctr = new THREE.Vector3();
  box.getSize(sz); box.getCenter(ctr);
  cubeMesh.scale.set(sz.x, sz.y, sz.z);
  cubeMesh.position.copy(ctr);
  boundingBoxHelper.geometry.dispose();
  boundingBoxHelper.geometry = new THREE.EdgesGeometry(new THREE.BoxGeometry(sz.x, sz.y, sz.z));
  boundingBoxHelper.position.copy(ctr);

  updateVisibility();
  currentFetchController = null;
}

function updateVisibility() {
  const mode = document.getElementById('rendering').value;
  atomPoints.visible = mode === 'sphere';
  bondLines.visible = mode === 'stick';
  cartoonMesh.visible = mode === 'cartoon';
  cubeMesh.visible = true;
  boundingBoxHelper.visible = true;
  updateBoundingBox(mode);
}

function onPointerMove(e) {
  if (!atomPoints || !atomPoints.visible) return;
  const rect = renderer.domElement.getBoundingClientRect();
  const mouse = new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1
  );
  const ray = new THREE.Raycaster();
  ray.setFromCamera(mouse, camera);
  const hits = ray.intersectObject(atomPoints);
  if (hits.length) {
    const atom = atomData[hits[0].index];
    tooltip.style.display = 'block';
    tooltip.style.left = e.clientX + 10 + 'px';
    tooltip.style.top = e.clientY + 10 + 'px';
    tooltip.textContent = `#${atom.serial} ${atom.element} ${atom.resname}`;
    clearTimeout(tooltipTimeout);
    tooltipTimeout = setTimeout(() => tooltip.style.display = 'none', 1000);
  } else {
    tooltip.style.display = 'none';
    clearTimeout(tooltipTimeout);
  }
}

function startAnimation() {
  if (isAnimating) return;
  isAnimating = true;
  document.getElementById('playBtn').disabled = true;
  document.getElementById('pauseBtn').disabled = false;
  playInterval = setInterval(() => {
    const s = document.getElementById('frameSlider');
    s.value = ((+s.value + 1) % numFrames);
    fetchAndRender(true);
  }, 200);
}

function stopAnimation() {
  isAnimating = false;
  if (playInterval) {
    clearInterval(playInterval);
    playInterval = null;
  }
  if (fetchTimeout) {
    clearTimeout(fetchTimeout);
    fetchTimeout = null;
  }
  if (currentFetchController) {
    currentFetchController.abort();
    currentFetchController = null;
  }

  document.getElementById('playBtn').disabled = false;
  document.getElementById('pauseBtn').disabled = true;
}

function updateBoundingBox(mode) {
  let target = mode === 'stick'
    ? bondLines
    : mode === 'cartoon'
      ? cartoonMesh
      : atomPoints;
  const box = new THREE.Box3().setFromObject(target);
  const size = new THREE.Vector3(), center = new THREE.Vector3();
  box.getSize(size); box.getCenter(center);
  cubeMesh.scale.set(size.x, size.y, size.z);
  cubeMesh.position.copy(center);
  boundingBoxHelper.geometry.dispose();
  boundingBoxHelper.geometry = new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z));
  boundingBoxHelper.position.copy(center);
}
