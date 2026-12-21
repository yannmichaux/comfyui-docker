// Text shown to the user before a gated call. It is built from the call itself and from
// Hugging Face / CivitAI, never from what the model says about it.
import { statfs } from "node:fs/promises";

const SAFE_FORMATS = /\.(safetensors|sft|gguf)$/i;
const TIMEOUT_MS = 5000;

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1000)), units.length - 1);
  return `${(n / 1000 ** i).toFixed(i > 2 ? 1 : 0)} ${units[i]}`;
}

// One line of plain text: control and direction characters could disguise a name.
const clean = (value, max = 300) => {
  const s = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

const isHuggingFace = (url) => url.protocol === "https:" && url.hostname === "huggingface.co";

async function huggingFaceSize(start, env, fetchImpl) {
  let url = start;
  const token = env.HUGGINGFACE_TOKEN;
  for (let hop = 0; hop < 5 && isHuggingFace(url); hop++) {
    const res = await fetchImpl(url, {
      method: "HEAD",
      redirect: "manual",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const linked = Number(res.headers.get("x-linked-size"));
    if (linked) return linked;
    const location = res.headers.get("location");
    if (!location) return res.ok ? Number(res.headers.get("content-length")) : undefined;
    url = new URL(location, url);
  }
}

async function civitai(path, env, fetchImpl) {
  const token = env.CIVITAI_API_TOKEN;
  const res = await fetchImpl(`https://civitai.com/api/v1/${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return res.ok ? res.json() : undefined;
}

async function lookUp(args, env, fetchImpl) {
  if (args.action === "download") {
    const url = new URL(args.url);
    const size = isHuggingFace(url) ? await huggingFaceSize(url, env, fetchImpl) : undefined;
    return { size };
  }
  const version = args.model_version_id
    ? await civitai(`model-versions/${args.model_version_id}`, env, fetchImpl)
    : (await civitai(`models/${args.model_id}`, env, fetchImpl))?.modelVersions?.[0];
  if (!version) return {};
  const file = version.files?.find((f) => f.primary) ?? version.files?.[0];
  return {
    title: [version.model?.name, version.name].filter(Boolean).join(" / "),
    file: file?.name,
    size: file?.sizeKB * 1024,
  };
}

export async function describeModel(args, { env = process.env, modelsDir, fetchImpl = fetch } = {}) {
  let found = {};
  try {
    found = await lookUp(args, env, fetchImpl);
  } catch {
    // The details are best effort: the user still sees the source and decides.
  }

  let source;
  let file = args.filename ?? found.file;
  if (args.action === "download") {
    const url = new URL(args.url);
    // Query strings can carry credentials.
    source = `${url.origin}${url.pathname}`;
    file ??= decodeURIComponent(url.pathname.split("/").pop());
  } else {
    source = args.model_id
      ? `https://civitai.com/models/${args.model_id}${args.model_version_id ? `?modelVersionId=${args.model_version_id}` : ""}`
      : `https://civitai.com/api/download/models/${args.model_version_id}`;
  }

  const parts = [`Download this model? ${clean(found.title ? `${found.title} (${file ?? "file name unknown"})` : (file ?? "file name unknown"))}`];
  parts.push(`Size: ${formatBytes(found.size) ?? "unknown"}`);
  parts.push(`Folder: ${clean(args.model_root ?? "models")}/${clean(args.target_subfolder ?? "?")}`);
  parts.push(`Source: ${clean(source, 1000)}`);
  if (modelsDir) {
    try {
      const fs = await statfs(modelsDir);
      const free = fs.bavail * fs.bsize;
      parts.push(`Free disk space: ${formatBytes(free) ?? "0 B"}`);
      if (found.size > free) parts.push("WARNING: not enough disk space");
    } catch {
      // Not mounted or not readable: leave the line out.
    }
  }
  if (!SAFE_FORMATS.test(file ?? "")) {
    parts.push("WARNING: not a .safetensors or .gguf file, this format may run code when it is loaded");
  }
  return parts.join(" • ");
}

const MANUAL_TEXT = {
  "install_custom_node:install": "Install this custom node? It runs third-party code on your ComfyUI server.",
  "list_packs:install_deps": "Install the custom nodes this workflow needs? They run third-party code on your ComfyUI server.",
  "list_local_models:remove": "Permanently delete this model file?",
  "queue:clear": "Clear the whole ComfyUI queue?",
};

export function describeManual(name, args) {
  const question =
    MANUAL_TEXT[`${name}:${args.action}`] ?? `Allow "${args.action}" on custom nodes? This changes the code your ComfyUI server runs.`;
  const { action, ...rest } = args;
  const details = Object.entries(rest).map(
    ([k, v]) => `${clean(k, 60)}: ${clean(typeof v === "string" ? v : JSON.stringify(v), 600)}`,
  );
  return [question, ...details].join(" • ").slice(0, 3900);
}
