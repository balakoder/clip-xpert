#!/usr/bin/env bash
# Sets up an isolated Python venv for the dewatermark tool and installs deps.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV="$HERE/.venv"

echo "== Python =="
python3 --version
echo "== pip =="
pip3 --version || true

echo "== Creating venv at $VENV =="
python3 -m venv "$VENV"
# shellcheck disable=SC1091
source "$VENV/bin/activate"

python -m pip install --upgrade pip
echo "== Installing opencv-python + numpy =="
python -m pip install "numpy" "opencv-python-headless"

echo "== Versions =="
python -c "import cv2, numpy; print('opencv', cv2.__version__, '| numpy', numpy.__version__)"
echo "SETUP_OK"
