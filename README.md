# MyMolViewer

A lightweight **3D Trajectory & Structure Browser** built with **Three.js** (frontend) and **FastAPI** (backend).

## Highlights

- **Load structures**: local `.pdb` and optional `.dcd`, or fetch by **PDB ID** (RCSB).
- **Visualization modes**:
  - **Show**: protein / water / both
  - **Rendering**: spheres, sticks (protein bonds), cartoon (alpha-carbon tube)
- **Per-group sizes**: separate **Protein Size** and **Water Size** controls.
- **Trajectory playback**: frame slider, play/pause (200 ms default), smooth prefetch, abortable fetches.
- **Auto-fit**: smart framing that avoids “zoom pogo” and respects clipping/box.
- **Tooltips**: 80 ms hover delay; works in spheres and sticks/cartoon (nearest-atom pick).
- **Simulation box**: Use Sim Box, Wrap to Box, Auto Center, Clip to Box.
- **Server-side caching**: frames are memory-mapped; fast streaming `/coords` with per-frame `X-Box` header.
- **Safe refresh after play**: if you change **Show**/**Rendering** after hitting **Play**, the app performs a **controlled page reload** and **resumes your job**. **File-name labels** next to the PDB/DCD buttons are preserved.
- **Cleanup**: `/cleanup/{job_id}` to remove memmaps; also triggered automatically when you close the tab (not during the controlled reload).

## Quick Start

1. **Clone**:
   ```bash
   git clone https://github.com/<your-username>/MyMolViewer.git
   cd MyMolViewer
Create & activate venv:

bash
Copy
Edit
python -m venv .venv
# macOS/Linux:
source .venv/bin/activate
# Windows (PowerShell):
.\.venv\Scripts\activate
Install dependencies:

bash
Copy
Edit
pip install -r requirements.txt
Minimal stack: fastapi, uvicorn[standard], numpy, MDAnalysis.
Optional: scipy (if you later enable faster neighbor searches).

Run backend:

bash
Copy
Edit
uvicorn main:app --reload
Open the frontend:

Just open index.html in your browser (or serve the folder statically).

## How to Use
Select PDB (and optionally DCD) and click Upload, or enter a PDB code and click Load by ID.

Choose Show (protein/water/both) and Rendering (spheres/sticks/cartoon).

Use Play to animate or drag the Frame slider.

Tweak Scale, Protein Size, Water Size. Use the mouse to orbit/pan/zoom.

### Box & Centering
Use Sim Box: draws the periodic box (from trajectory metadata).

Wrap to Box: wraps coordinates into the central box.

Auto Center: recenters the current selection (protein/water/both).

Clip to Box: clips geometry to the box planes.

### Tooltips & Picking
A short 80 ms hover delay reduces flicker across dense waters.

Spheres: true point hit-test with distance threshold.

Sticks/Cartoon: tooltip picks the nearest atom to the cursor via a lightweight KD search.

### Changing Show/Rendering After Play
If you change Show or Rendering after you’ve pressed Play, the viewer performs a controlled reload:

The current job and UI state are restored.

File-name labels next to PDB/DCD are preserved.

Timeline resets to frame 0 to avoid desync.

## Architecture
### Backend (FastAPI)

Pre-processes the PDB (+ optional DCD) with MDAnalysis.

Memmaps full trajectory to a single float32 file: shape (frames, atoms, 3).

Computes a quick bond list (protein; first frame) and atom metadata.

CORS enabled for local development.

### Endpoints

POST /upload → { "job_id": "job0" }

Form fields: pdb (required), dcd (optional)

GET /meta/{job_id} → counts, atom metadata, bonds, selection indices, box0

GET /coords/{job_id}?frame=N → binary stream (Float32Array of xyz), headers:

X-Atoms: <N>

X-Box: Lx,Ly,Lz[,alpha,beta,gamma] (when available)

GET /frames/{job_id} → { "num_frames": F } (legacy/optional)

GET /structure/{job_id} → JSON (debug/legacy)

DELETE /cleanup/{job_id} (also accepts POST) → removes memmaps and uploaded files

### Frontend (Three.js)

Uses Points for spheres (separate materials for protein/water), LineSegments for sticks, and a TubeGeometry for cartoon (CA trace).

Client caches frames, prefetches ahead during playback, and aborts stale fetches.

Auto-fit uses object bounding boxes or the sim box (when clipping is active).

Controlled reload for state-safe mode changes after Play; file labels preserved.

## Troubleshooting
Changed Show/Rendering after Play and view looked wrong? This build does a full, clean reload & resume to guarantee correctness.

No frames / bad range: Ensure your DCD matches the PDB topology (MDAnalysis must read both).

Job disappears after reload: If the backend was restarted, re-upload your files.

Cleanup: Close the tab to auto-clean. To force: DELETE /cleanup/{job_id}.

## License
MIT. See LICENSE.
