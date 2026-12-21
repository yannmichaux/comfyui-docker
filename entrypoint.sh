#!/bin/bash
set -euo pipefail

VENV=/app/venv
VENV_PY="$VENV/bin/python"
MARKER="$VENV/.comfyui-docker-env"
COMFY=/app/comfyui
PYTHON_BIN="/usr/local/bin/python${PYTHON_VERSION}"
TORCH_URL="https://download.pytorch.org/whl/${TORCH_INDEX}"

uvpip() { uv pip install --python "$VENV_PY" "$@"; }

current_py=""
if [ -x "$VENV_PY" ]; then
    current_py="$("$VENV_PY" -c 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")' 2>/dev/null || true)"
fi

# (Re)create the venv when missing, broken, or built for another Python version
if [ "$current_py" != "$PYTHON_VERSION" ]; then
    echo "--------------------------------------------------------"
    if [ -n "$(ls -A "$VENV" 2>/dev/null)" ]; then
        echo "⚠️  Venv in /app/venv is unusable or uses Python '${current_py:-unknown}'."
        echo "♻️  Recreating it with Python ${PYTHON_VERSION} (custom-node deps will be reinstalled"
        echo "    by ComfyUI-Manager / on next node install)."
        find "$VENV" -mindepth 1 -delete
    else
        echo "🔄 Volume /app/venv is empty (first launch)."
    fi
    echo "📦 Creating Python ${PYTHON_VERSION} virtual environment..."
    echo "--------------------------------------------------------"
    uv venv --seed --python "$PYTHON_BIN" "$VENV"
    uvpip --upgrade pip uv
fi

# Install / upgrade PyTorch when the venv is new or the CUDA wheel index changed
if [ "$(cat "$MARKER" 2>/dev/null || true)" != "torch=${TORCH_INDEX}" ]; then
    echo "📦 Installing PyTorch (${TORCH_INDEX})..."
    # --reinstall-package also allows switching to an older index (e.g. cu130 -> torch 2.14.1)
    uvpip --upgrade torch torchvision torchaudio --index-url "$TORCH_URL" \
        --reinstall-package torch --reinstall-package torchvision --reinstall-package torchaudio

    echo "📦 Installing rembg with GPU support..."
    # Optional: onnxruntime-gpu wheels are not available for every platform/CUDA combo
    uvpip "rembg[gpu]" || echo "⚠️  rembg[gpu] could not be installed, continuing without it."

    echo "torch=${TORCH_INDEX}" > "$MARKER"
fi

# Always sync ComfyUI + Manager requirements (no-op when already satisfied),
# so a newer image with new requirements works with an existing venv volume.
echo "📦 Syncing ComfyUI and ComfyUI-Manager requirements..."
uvpip -r "$COMFY/requirements.txt" -r "$COMFY/manager_requirements.txt"

# MCP server for Claude: a separate process, so that a crash never touches ComfyUI
case "${COMFYUI_MCP_ENABLED:-true}" in
    true|1|yes|on)
        echo "🤖 Starting the MCP server on port ${COMFYUI_MCP_PORT:-9100} (COMFYUI_MCP_ENABLED=false to disable)..."
        (
            export COMFYUI_URL="http://127.0.0.1:${COMFYUI_PORT}" COMFYUI_PATH="$COMFY" COMFYUI_PYTHON="$VENV_PY"
            # Same volume as the models: downloads are hard-linked into place instead of copied
            export COMFYUI_DOWNLOAD_CACHE_DIR="${COMFYUI_DOWNLOAD_CACHE_DIR:-$COMFY/models/.mcp-cache}"
            export COMFYUI_LRU_CACHE_SIZE_GB="${COMFYUI_LRU_CACHE_SIZE_GB:-1}"
            # The version is pinned by the image, and the sidebar panel is not used
            export COMFYUI_MCP_AUTO_UPDATE_DISABLE=1 COMFYUI_MCP_PANEL_AUTOINSTALL=0
            while true; do
                node /opt/mcp/server.js || true
                echo "[mcp] stopped, restarting in 10 s"
                sleep 10
            done
        ) &
        ;;
    *) echo "🤖 MCP server disabled (COMFYUI_MCP_ENABLED=${COMFYUI_MCP_ENABLED})" ;;
esac

echo "🚀 Starting ComfyUI on port ${COMFYUI_PORT}..."
cd "$COMFY"
# Extra ComfyUI flags: COMFYUI_ARGS env (e.g. "--lowvram --preview-method auto") and/or container command
read -r -a EXTRA_ARGS <<< "${COMFYUI_ARGS:-}"
exec "$VENV_PY" main.py --listen 0.0.0.0 --port "${COMFYUI_PORT}" --enable-manager "${EXTRA_ARGS[@]}" "$@"
