# main.py

import traceback
import tempfile
import os
from typing import Dict, Any, List, Tuple

from fastapi import FastAPI, UploadFile, File, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
import MDAnalysis as mda
import numpy as np

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["access-control-allow-origin", "X-Atoms", "X-Box"],
)

BOND_CUTOFF = 1.6
BOND_METHOD_AUTO_THRESHOLD = 6000

store: Dict[str, Dict[str, Any]] = {}

@app.get("/ping")
async def ping():
    return {"ping": "pong"}

@app.exception_handler(Exception)
async def all_exceptions(request: Request, exc: Exception):
    traceback.print_exc()
    resp = JSONResponse(status_code=500, content={"detail": str(exc)})
    resp.headers["Access-Control-Allow-Origin"] = "*"
    return resp

def _safe_element(atom) -> str:
    try:
        e = atom.element
        if e is None:
            raise ValueError()
        return str(e)
    except Exception:
        nm = str(getattr(atom, "name", "") or "")
        return nm[:1] if nm else "C"

def _compute_bonds_bruteforce(coords: np.ndarray, cutoff: float = BOND_CUTOFF) -> List[Tuple[int, int]]:
    N = coords.shape[0]
    cutoff2 = float(cutoff * cutoff)
    out: List[Tuple[int, int]] = []
    for i in range(N):
        pi = coords[i]
        dx = coords[i + 1 :, 0] - pi[0]
        dy = coords[i + 1 :, 1] - pi[1]
        dz = coords[i + 1 :, 2] - pi[2]
        dist2 = dx*dx + dy*dy + dz*dz
        js = np.nonzero(dist2 <= cutoff2)[0]
        for jrel in js.tolist():
            out.append((i, i + 1 + jrel))
    return out

def _compute_bonds_ckdtree(coords: np.ndarray, cutoff: float = BOND_CUTOFF) -> List[Tuple[int,int]] | None:
    try:
        from scipy.spatial import cKDTree  # type: ignore
        pairs = cKDTree(coords).query_pairs(r=float(cutoff))
        out = [(min(i, j), max(i, j)) for (i, j) in pairs]
        out.sort()
        return out
    except Exception:
        return None

def _compute_bonds_auto(coords: np.ndarray, cutoff: float = BOND_CUTOFF) -> List[Tuple[int,int]]:
    if coords.shape[0] >= BOND_METHOD_AUTO_THRESHOLD:
        out = _compute_bonds_ckdtree(coords, cutoff)
        if out is not None:
            return out
    return _compute_bonds_bruteforce(coords, cutoff)

def _selection_indices(u: mda.Universe) -> Dict[str, List[int]]:
    atoms_all = u.atoms
    prot = u.select_atoms("protein")
    wat  = u.select_atoms("resname HOH or resname WAT or resname TIP3W or segid WT1")
    return {
        "protein": prot.indices.astype(int).tolist(),
        "water":   wat.indices.astype(int).tolist(),
        "both":    atoms_all.indices.astype(int).tolist(),
    }

def _atom_meta(u: mda.Universe) -> List[dict]:
    meta = []
    for a in u.atoms:
        meta.append({
            "serial": int(getattr(a, "id", a.index + 1)),
            "name":   str(getattr(a, "name", "")),
            "element": _safe_element(a),
            "resname": str(getattr(a, "resname", "")),
            "segid":   str(getattr(a, "segid", "")),
        })
    return meta

def _ts_box(ts) -> list | None:
    # MDAnalysis stores dimensions as [lx, ly, lz, alpha, beta, gamma]
    dims = getattr(ts, "dimensions", None)
    if dims is None:
        return None
    try:
        dims = [float(x) for x in dims]
        if len(dims) >= 6 and all(np.isfinite(dims[:3])):
            return [dims[0], dims[1], dims[2], dims[3], dims[4], dims[5]]
    except Exception:
        pass
    return None

@app.post("/upload")
async def upload(pdb: UploadFile = File(...), dcd: UploadFile = File(None)):
    # persist uploads
    suffix = os.path.splitext(pdb.filename)[1] or ".pdb"
    tmp_pdb = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    tmp_pdb.write(await pdb.read()); tmp_pdb.close()
    pdb_path = tmp_pdb.name

    dcd_path = None
    if dcd:
        suffix_d = os.path.splitext(dcd.filename)[1] or ".dcd"
        tmp_dcd = tempfile.NamedTemporaryFile(delete=False, suffix=suffix_d)
        tmp_dcd.write(await dcd.read()); tmp_dcd.close()
        dcd_path = tmp_dcd.name

    u = mda.Universe(pdb_path, dcd_path) if dcd_path else mda.Universe(pdb_path)
    F = int(getattr(u.trajectory, "n_frames", 1) or 1)
    N = int(len(u.atoms))

    # coords memmap (F, N, 3)
    coords_tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".coords.f32.npy"); coords_tmp.close()
    coords_path = coords_tmp.name
    coords_mm = np.memmap(coords_path, dtype=np.float32, mode="w+", shape=(F, N, 3))
    box_by_frame: list[list | None] = []

    for fi, ts in enumerate(u.trajectory):
        coords_mm[fi, :, :] = ts.positions.astype(np.float32)
        box_by_frame.append(_ts_box(ts))
    del coords_mm

    first = np.memmap(coords_path, dtype=np.float32, mode="r", shape=(F, N, 3))[0]
    bonds = _compute_bonds_auto(first, cutoff=BOND_CUTOFF)

    meta = _atom_meta(u)
    sel_idx = _selection_indices(u)

    job_id = f"job{len(store)}"
    store[job_id] = {
        "u": u,
        "frames": F,
        "atoms": N,
        "coords_path": coords_path,
        "bonds": bonds,
        "meta": meta,
        "sel_idx": sel_idx,
        "pdb_path": pdb_path,
        "dcd_path": dcd_path,
        "box": box_by_frame,  # list of [Lx,Ly,Lz,alpha,beta,gamma] or None
    }
    return {"job_id": job_id}

@app.get("/frames/{job_id}")
async def frames(job_id: str):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "job_id not found")
    return {"num_frames": int(job["frames"])}

@app.get("/meta/{job_id}")
async def meta(job_id: str):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "job_id not found")
    # provide first frame box (if any) as a hint
    first_box = None
    if job["box"]:
        first_box = job["box"][0]
    return {
        "num_frames": int(job["frames"]),
        "num_atoms": int(job["atoms"]),
        "atoms": job["meta"],
        "bonds": [{"a": a, "b": b} for (a, b) in job["bonds"]],
        "sel": job["sel_idx"],
        "box0": first_box,  # may be None
    }

@app.get("/coords/{job_id}")
async def coords(job_id: str, frame: int = 0):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "job_id not found")

    F = int(job["frames"]); N = int(job["atoms"])
    if frame < 0 or frame >= F:
        raise HTTPException(400, f"Frame out of range [0, {F-1}]")

    mm = np.memmap(job["coords_path"], dtype=np.float32, mode="r", shape=(F, N, 3))
    arr = np.asarray(mm[frame])

    # pack box header if available
    box = job["box"][frame] if frame < len(job["box"]) else None
    headers = {
        "X-Atoms": str(N),
        "Content-Type": "application/octet-stream",
        "Access-Control-Expose-Headers": "X-Atoms, X-Box",
    }
    if box:
        # send as comma-separated floats
        headers["X-Box"] = ",".join(str(float(x)) for x in box)

    def _gen():
        yield arr.tobytes()

    return StreamingResponse(_gen(), headers=headers, media_type="application/octet-stream")

# legacy JSON (still useful for debugging)
@app.get("/structure/{job_id}")
async def structure(job_id: str, sel: str = "both", scale: float = 1.0, frame: int = 0):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "job_id not found")
    F = int(job["frames"]); N = int(job["atoms"])
    if frame < 0 or frame >= F:
        raise HTTPException(400, f"Frame out of range [0, {F-1}]")
    mm = np.memmap(job["coords_path"], dtype=np.float32, mode="r", shape=(F, N, 3))
    coords = (np.asarray(mm[frame]) * float(scale)).astype(np.float32)

    if sel not in ("protein","water","both"): sel = "both"
    keep_idx = job["sel_idx"][sel]
    meta = job["meta"]

    atom_list = [{
        "serial": int(meta[ai]["serial"]),
        "name":   meta[ai]["name"],
        "element":meta[ai]["element"],
        "resname":meta[ai]["resname"],
        "segid":  meta[ai]["segid"],
        "x": float(coords[ai,0]), "y": float(coords[ai,1]), "z": float(coords[ai,2]),
        "radius": 1.5
    } for ai in keep_idx]

    keep_set = set(keep_idx)
    idx_map = {ai: i for i, ai in enumerate(keep_idx)}
    bond_list = [{"a": idx_map[a], "b": idx_map[b]}
                 for (a,b) in job["bonds"] if a in keep_set and b in keep_set]

    return {"job_id": job_id, "frame": frame, "atoms": atom_list, "bonds": bond_list}

def _safe_unlink(path: str | None):
    if not path: return
    try: os.remove(path)
    except Exception: pass

@app.api_route("/cleanup/{job_id}", methods=["DELETE", "POST"])
async def cleanup(job_id: str):
    job = store.pop(job_id, None)
    if not job:
        return {"status": "ok", "message": "job not found (already cleaned?)"}
    _safe_unlink(job.get("coords_path"))
    _safe_unlink(job.get("pdb_path"))
    _safe_unlink(job.get("dcd_path"))
    try: job["u"] = None
    except Exception: pass
    return {"status": "ok", "message": f"cleaned job {job_id}"}
