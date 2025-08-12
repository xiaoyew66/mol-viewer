# mol-viewer

3D Trajectory & Structure Browser built with Three.js and FastAPI.

## Features

* **Load Structures**: Local `.pdb` and `.dcd` files or fetch by PDB ID from RCSB.
* **Visualization Modes**: Protein, water, or both; render as spheres, sticks, or cartoons.
* **Trajectory Playback**: Frame slider, play/pause at 200 ms intervals, auto-reset on mode change.
* **Interactive Controls**: Orbit + zoom, scale adjustment, bounding box, atom tooltips.

## Installation

1. Clone the repo:

   ```bash
   git clone https://github.com/xiaoyew66//mol-viewer.git
   cd mol-viewer
   ```
2. Create & activate a Python virtual environment:

   ```bash
   python3 -m venv .venv
   source .venv/bin/activate   # macOS/Linux
   .\.venv\Scripts\activate    # Windows PowerShell
   ```
3. Install dependencies:

   ```bash
   python -m pip install -r requirements.txt
   ```
4. Start the backend:

   ```bash
   uvicorn main:app --reload
   ```
5. Open `index.html` in your browser.

## Usage

* Upload local `.pdb`/`.dcd` or enter a PDB code.
* Choose what to show (protein, water, both) and rendering style.
* Scrub frames or hit play to animate.
* Adjust scale and use mouse/touch to orbit, pan, and zoom.

## Next Steps

* Support mmCIF & other trajectory formats
* Add color schemes (element, chain, secondary structure)
* Measurement tools (distance/angle)
* Export snapshots, GIFs, or video
* Collaborative view sync

## License

This project is released under the **MIT License**. See [LICENSE](LICENSE) for details.
