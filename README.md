# ComfyUI + ComfyUI Manager — CUDA 13 Docker Image

[![GitHub Build](https://img.shields.io/github/actions/workflow/status/yannmichaux/comfyui-docker/build-docker.yml?style=for-the-badge&logo=github)](https://github.com/yannmichaux/comfyui-docker/actions)
[![GitHub Release](https://img.shields.io/github/v/release/yannmichaux/comfyui-docker?style=for-the-badge&logo=github)](https://github.com/yannmichaux/comfyui-docker/releases)
[![Docker Version](https://img.shields.io/docker/v/yannmichaux/comfyui?sort=semver&style=for-the-badge&logo=docker)](https://hub.docker.com/r/yannmichaux/comfyui/tags)
[![License: MIT](https://img.shields.io/badge/License-MIT-green?style=for-the-badge)](LICENSE)
[![ComfyUI](https://img.shields.io/badge/Powered%20by-ComfyUI-blueviolet?style=for-the-badge)](https://github.com/comfyanonymous/ComfyUI)

> A ready-to-run **ComfyUI + ComfyUI Manager** Docker image with **CUDA 13.2** (PyTorch wheels), **Python 3.12**, and **PyTorch 2.15 (CU132)**, fully GPU-accelerated and optimized for homelabs, servers, and AI workstations.

---

## ✨ Overview

This project provides a production-ready Docker image for running **ComfyUI** with **ComfyUI Manager**:

- 🔧 Base image: `ubuntu:26.04` (CUDA libraries are shipped by the PyTorch wheels)
- 🐍 Python **3.12** (managed by `uv`) in a dedicated virtual environment
- 🔥 PyTorch (CU132 wheels) for NVIDIA GPU acceleration
- 🧩 ComfyUI + ComfyUI Manager (`comfyui_manager` pip package, `--enable-manager`)
- 📂 Clean volume structure for `input`, `output`, and `models`
- 🖥️ Multi-arch: `linux/amd64` and `linux/arm64`
- 🌐 Web UI exposed on port **8188**
- 🤖 MCP server for **Claude** and **Claude Code** on port **9100** ([details](#-mcp-server-claude--claude-code))

---

## 📦 Docker Hub & Source Code

- **Docker Hub:** [`yannmichaux/comfyui`](https://hub.docker.com/r/yannmichaux/comfyui)
- **GitHub Repo:** [`yannmichaux/comfyui-docker`](https://github.com/yannmichaux/comfyui-docker)

---

## 🧱 Image Contents

The image includes:

- **OS & Runtime**
  - Ubuntu 26.04
  - CUDA 13.2 libraries (from the PyTorch `cu132` wheels)
  - Default: NVIDIA driver **R580+** and a Turing or newer GPU (see [GPU & driver compatibility](#-gpu--driver-compatibility) for older setups)
- **Language & Libraries**
  - Python 3.12 (uv-managed, `/usr/local/bin/python3.12`)
  - Virtual environment at `/app/venv` (created on first launch, persist it with a volume)
  - PyTorch + torchvision + torchaudio (CU132 wheels)
- **Applications**
  - ComfyUI (pinned release tag, cloned into `/app/comfyui`)
  - ComfyUI Manager (pip package from `manager_requirements.txt`)
- **Ports**
  - Exposes port `8188` (web UI) and `9100` (MCP server)

---

## 📁 Container Directory Layout

```text
/app/comfyui
├── input/        # Input images
├── output/       # Generated outputs
├── models/       # Checkpoints, LoRAs, VAEs, upscalers...
└── custom_nodes/   # Custom nodes installed via the Manager
/app/venv          # Python virtual environment (created on first launch)
```

Mount these directories on the host for persistence.

---

## 🚀 Quick Start

### 1. Pull the versioned Docker image

```bash
docker pull yannmichaux/comfyui:latest
```

### 2. Run the container

```bash
docker run -d \
  --gpus all \
  --name comfyui \
  -p 8188:8188 \
  -p 9100:9100 \
  -v /mnt/comfy/input:/app/comfyui/input \
  -v /mnt/comfy/output:/app/comfyui/output \
  -v /mnt/comfy/models:/app/comfyui/models \
  -v /mnt/comfy/custom_nodes:/app/comfyui/custom_nodes \
  -v /mnt/comfy/venv:/app/venv \
  yannmichaux/comfyui:<version>
```

Access ComfyUI:

```
http://localhost:8188
```

Connect Claude Code (optional, see [MCP server](#-mcp-server-claude--claude-code)):

```bash
claude mcp add --transport http comfyui http://localhost:9100/mcp
```

---

## 🐳 docker-compose Example

```yaml
services:
  comfyui:
    image: yannmichaux/comfyui:latest
    container_name: comfyui
    restart: unless-stopped
    ports:
      - 8188:8188
      - 9100:9100   # MCP server for Claude, no authentication by default
    volumes:
      - /mnt/comfy/input:/app/comfyui/input
      - /mnt/comfy/output:/app/comfyui/output
      - /mnt/comfy/models:/app/comfyui/models
      - /mnt/comfy/custom_nodes:/app/comfyui/custom_nodes
      - /mnt/comfy/venv:/app/venv
    runtime: nvidia
    environment:
      - NVIDIA_VISIBLE_DEVICES=all
```

## 🎛️ GPU & driver compatibility

PyTorch is installed on first launch, from the index set by the `TORCH_INDEX` environment variable. Override it at runtime (no rebuild needed) to match your host driver and GPU. Check your driver with `nvidia-smi`.

| `TORCH_INDEX` | PyTorch | Host driver | GPUs |
| --- | --- | --- | --- |
| `cu132` *(default)* | 2.15.x | R580+ | Turing (RTX 20xx) and newer |
| `cu134` | 2.15.x | R595+ | Turing and newer |
| `cu130` | 2.14.1 | R580+ | Turing and newer (fallback if `cu132` fails to init CUDA) |
| `cu126` | 2.14.1 | R525+ | Maxwell / Pascal (GTX 9xx/10xx) / Volta, or older drivers |

Changing `TORCH_INDEX` reinstalls PyTorch in the existing venv on next start.

---

## 🔧 Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `TORCH_INDEX` | `cu132` | PyTorch wheel index, see the table above |
| `COMFYUI_ARGS` | *(empty)* | Extra ComfyUI flags, e.g. `--lowvram --preview-method auto` |
| `COMFYUI_PORT` | `8188` | Port ComfyUI listens on inside the container |
| `COMFYUI_MCP_ENABLED` | `true` | Set to `false` to turn the MCP server off |
| `COMFYUI_MCP_PORT` | `9100` | Port the MCP server listens on inside the container |
| `COMFYUI_MCP_HTTP_TOKEN` | *(empty)* | Require this token on the MCP server (`Authorization: Bearer` or `X-API-Key`) |
| `HUGGINGFACE_TOKEN` / `CIVITAI_API_TOKEN` | *(empty)* | Let the MCP server download gated models |

> ⚠️ Do not put `--disable-api-nodes` in `COMFYUI_ARGS` just to hide the paid nodes: it is now an alias of `--offline`, which also blocks the web UI's internet access (missing-model detection breaks). Use `--disable-partner-nodes`.

Extra flags can also be passed as the container command (`docker run ... yannmichaux/comfyui:latest --cpu`).

---

## 🤖 MCP server (Claude & Claude Code)

The image runs an [MCP](https://modelcontextprotocol.io) server next to ComfyUI, so Claude can run any workflow, look at the results, and find and download the models a request needs. It is [`comfyui-mcp`](https://github.com/artokun/comfyui-mcp) behind a small gateway ([`mcp/`](mcp)) that limits what it can do and asks for your approval.

| Claude wants to | What happens |
| --- | --- |
| Run, build or save workflows, edit images, search models and nodes | Runs directly |
| Download a model | You see its name, size, folder and source, and approve it |
| Install, update or remove a custom node, delete a model, clear the queue | You approve it manually |
| Update ComfyUI, restart it, publish files or issues, rent GPUs | Disabled |

Approval requests need a Claude app that supports MCP forms (protocol `2026-07-28`). With an older client, custom nodes are refused, and Claude has to show you the model in the conversation before it can download it: that last step relies on Claude, not on a form.

**Publish the port** (`9100:9100`, as in the examples), then connect:

```bash
claude mcp add --transport http comfyui http://<host>:9100/mcp
```

Claude on the web and mobile connects from the internet: add `https://<your-domain>/mcp` under **Settings → Connectors → Add custom connector**.

### Security

Like ComfyUI, the MCP server has **no authentication by default**. Only publish its port on a network you trust, set `COMFYUI_MCP_HTTP_TOKEN`, or put it behind an authenticating proxy. With `network_mode: host`, the port is open as soon as the container starts.

### Behind Cloudflare Access

1. Route a separate hostname (e.g. `comfy-mcp.example.com`) of your tunnel to port `9100`.
2. Create a [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/), and a self-hosted Access application for that hostname with a **Service Auth** policy that includes the token.
3. Set `read_service_tokens_from_header` to `Authorization` on the application (API only, see [the Cloudflare docs](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#authenticate-with-a-single-header)).
4. In Claude, add this request header to the connector. Leave `COMFYUI_MCP_HTTP_TOKEN` empty, since it uses the same header.

```text
Authorization: {"cf-access-client-id": "<CLIENT_ID>", "cf-access-client-secret": "<CLIENT_SECRET>"}
```

For Claude Code, pass the same header with `--header`.

### Good to know

- Custom nodes only load after a ComfyUI restart, which Claude cannot trigger.
- Released custom nodes are installed by ComfyUI-Manager. For a Git URL it refuses (its default when ComfyUI listens on the network), the MCP server clones the repository itself: your approval is then the only safeguard, so check the URL. `nightly` versions of registry nodes and the `fix` action stay blocked by ComfyUI-Manager.
- To edit your own image ("make the bananas blue"), Claude Code sends the file to `/upload/image` on the MCP port, then calls `edit_image`. Claude on the web and mobile cannot send files: drop the image in the ComfyUI web UI and give Claude its name.
- `edit_image` uses FLUX.2 Klein (distilled), its VAE and its Qwen 3 text encoder. If they are missing, Claude offers to download them.

---

## 🗄️ Example: TrueNAS Scale

1. **Apps → Configuration → Settings**: enable **Install NVIDIA Drivers**, then check on the host shell with `nvidia-smi` (driver **580+** required for CUDA 13).
2. Create a dataset, e.g. `/mnt/tank/apps/comfyui`, with sub-folders `input`, `output`, `models`, `custom_nodes`, `venv`.
3. **Apps → Discover Apps → ⋮ → Install via YAML**:

```yaml
services:
  comfyui:
    image: yannmichaux/comfyui:latest
    container_name: comfyui
    restart: unless-stopped
    ports:
      - 8188:8188
      - 9100:9100   # MCP server for Claude, no authentication by default
    environment:
      - NVIDIA_VISIBLE_DEVICES=all
      # - TORCH_INDEX=cu130   # fallback if your driver is too old for cu132 (PyTorch 2.14.1)
    volumes:
      - /mnt/tank/apps/comfyui/input:/app/comfyui/input
      - /mnt/tank/apps/comfyui/output:/app/comfyui/output
      - /mnt/tank/apps/comfyui/models:/app/comfyui/models
      - /mnt/tank/apps/comfyui/custom_nodes:/app/comfyui/custom_nodes
      - /mnt/tank/apps/comfyui/venv:/app/venv
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```

The first start downloads PyTorch (~4 GB) into the `venv` dataset: follow it in the app logs. Next starts take a few seconds.

---

## ⚙️ Build arguments

| Argument | Default | Description |
| --- | --- | --- |
| `PYTHON_VERSION` | `3.12` | Python used for the venv (`3.13` is the version recommended by ComfyUI) |
| `TORCH_INDEX` | `cu132` | PyTorch wheel index (`cu132`, `cu134`...) |
| `COMFYUI_REF` | `v0.49.1` | ComfyUI tag or branch (`master` for bleeding edge) |

```bash
docker build --build-arg PYTHON_VERSION=3.13 -t comfyui:py313 .
```

Changing `PYTHON_VERSION` recreates `/app/venv` on next start; changing `TORCH_INDEX` upgrades PyTorch in place.

---

## 🧪 Debugging & Tools

- Follow logs: `docker logs -f comfyui`
- Shell into the container: `docker exec -it comfyui bash`
- GPU checks: `nvidia-smi`

---

## 🤝 Contributing

Contributions are welcome!
Open issues, PRs, or feature requests directly on GitHub.

---

## 📜 License (MIT)

This project is licensed under the terms of the **MIT License**.
See the [LICENSE](LICENSE) file for details.

---

## 🙌 Credits

- [ComfyUI](https://github.com/comfyanonymous/ComfyUI)
- [ComfyUI Manager](https://github.com/Comfy-Org/ComfyUI-Manager)
- [comfyui-mcp](https://github.com/artokun/comfyui-mcp)
- [NVIDIA CUDA Images](https://hub.docker.com/r/nvidia/cuda)
