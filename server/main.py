# main.py

import traceback
import tempfile
import os

from fastapi import FastAPI, UploadFile, File, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
import MDAnalysis as mda
import numpy as np

app = FastAPI()

# CORS configuration (dev only)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["access-control-allow-origin"],
)

# In-memory store of Universes
store: dict[str, mda.Universe] = {}

@app.get("/ping")
async def ping():
    print("🔥 /ping called", flush=True)
    return {"ping": "pong"}

@app.exception_handler(Exception)
async def all_exceptions(request: Request, exc: Exception):
    print("=== Unhandled error ===", flush=True)
    traceback.print_exc()
    resp = JSONResponse(status_code=500, content={"detail": str(exc)})
    resp.headers["Access-Control-Allow-Origin"] = "*"
    return resp

@app.post("/upload")
async def upload(pdb: UploadFile = File(...), dcd: UploadFile = File(None)):
    suffix = os.path.splitext(pdb.filename)[1] or ".pdb"
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    data = await pdb.read()
    tmp.write(data)
    tmp.close()
    pdb_path = tmp.name

    dcd_path = None
    if dcd:
        suffix_d = os.path.splitext(dcd.filename)[1] or ".dcd"
        tmp_d = tempfile.NamedTemporaryFile(delete=False, suffix=suffix_d)
        data_d = await dcd.read()
        tmp_d.write(data_d)
        tmp_d.close()
        dcd_path = tmp_d.name

    u = mda.Universe(pdb_path, dcd_path) if dcd_path else mda.Universe(pdb_path)
    job_id = f"job{len(store)}"
    store[job_id] = u
    return {"job_id": job_id}

@app.get("/frames/{job_id}")
async def frames(job_id: str):
    if job_id not in store:
        raise HTTPException(404, "job_id not found")
    u = store[job_id]
    try:
        n = u.trajectory.n_frames
    except:
        n = 1
    return {"num_frames": n}

@app.get("/structure/{job_id}")
async def structure(
    job_id: str,
    sel: str = "both",
    scale: float = 1.0,
    frame: int = 0,
    cutoff: float = 1.6,  # bond cutoff in Å
):
    if job_id not in store:
        raise HTTPException(404, "job_id not found")
    u = store[job_id]
    try:
        u.trajectory[frame]
    except Exception as e:
        raise HTTPException(400, f"Frame error: {e}")

    # selection
    if sel == "protein":
        atoms = u.select_atoms("protein")
    elif sel == "water":
        atoms = u.select_atoms("resname HOH or resname WAT or resname TIP3W or segid WT1")
    else:
        atoms = u.atoms

    # get positions and apply scale
    coords = atoms.positions * scale
    atom_list = []
    idx_map = {}
    for i, atom in enumerate(atoms):
        idx_map[atom.index] = i
        atom_list.append({
            "serial": int(atom.id),
            "name": atom.name,
            "element": atom.element,
            "resname": atom.resname,
            "segid": atom.segid,
            "x": float(coords[i, 0]),
            "y": float(coords[i, 1]),
            "z": float(coords[i, 2]),
            "radius": getattr(atom, "radius", 1.5),
        })

    # distance‐based bond generation
    n_atoms = len(atoms)
    bond_list = []
    cutoff2 = (cutoff * scale) ** 2
    # brute‐force O(N^2); okay for small proteins
    for i in range(n_atoms):
        for j in range(i + 1, n_atoms):
            dx = coords[i, 0] - coords[j, 0]
            dy = coords[i, 1] - coords[j, 1]
            dz = coords[i, 2] - coords[j, 2]
            if dx * dx + dy * dy + dz * dz <= cutoff2:
                bond_list.append({"a": i, "b": j})

    return {
        "job_id": job_id,
        "frame": frame,
        "atoms": atom_list,
        "bonds": bond_list,
    }
