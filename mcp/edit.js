// The edit_image tool: change an existing image from a written instruction, with FLUX.2 Klein.
// It only uses nodes that ship with ComfyUI.
export const EDIT_TOOL = {
  name: "edit_image",
  title: "Edit an image",
  description: `Edit an existing image from an instruction (image to image), e.g. "make the bananas blue" or "put it on a wooden table", keeping the rest unchanged. Uses the installed FLUX.2 Klein model.
The image must be in ComfyUI's input directory: see the server instructions for sending a file, or use upload_image action:"stage" for an image ComfyUI generated.
Returns a prompt_id at once: follow it with queue action:"status", then show the result with get_history and get_image. The result is about 1 megapixel. It cannot make a transparent background.`,
  inputSchema: {
    type: "object",
    properties: {
      image: { type: "string", minLength: 1, description: "File name in ComfyUI's input directory, as returned by the upload." },
      instruction: {
        type: "string",
        minLength: 1,
        description: "What to change, in English, and what must stay the same.",
      },
      seed: { type: "integer", minimum: 0, description: "Random if omitted. Change it to get another variant." },
    },
    required: ["image", "instruction"],
  },
};

// The "base" variants need other sampling settings.
const isKlein = (f) => /flux[-_.]?2.*klein/i.test(f) && !/base/i.test(f) && /\.safetensors$/i.test(f);
// Klein 4B and 9B each have their own text encoder.
const encoderFor = (unet) => (/9b/i.test(unet) ? /qwen[-_.]?3[-_.]8b/i : /qwen[-_.]?3[-_.]4b/i);

/** Model files to use, or { missing } naming what is not installed. */
export async function findModels(comfyUrl, fetchImpl = fetch) {
  const list = async (folder) => {
    const res = await fetchImpl(`${comfyUrl}/models/${folder}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`ComfyUI answered HTTP ${res.status} when listing ${folder}`);
    return res.json();
  };
  const [unets, vaes, encoders] = await Promise.all(["diffusion_models", "vae", "text_encoders"].map(list));
  const unet = unets.find(isKlein);
  const vae = vaes.find((f) => /flux[-_.]?2/i.test(f));
  const clip = encoders.find((f) => encoderFor(unet ?? "").test(f));
  const missing = [
    !unet && "FLUX.2 Klein, distilled, .safetensors (diffusion_models)",
    !vae && "the FLUX.2 VAE (vae)",
    !clip && `the Qwen 3 ${/9b/i.test(unet ?? "") ? "8B" : "4B"} text encoder (text_encoders)`,
  ].filter(Boolean);
  return missing.length ? { missing } : { unet, vae, clip };
}

/** ComfyUI workflow (API format). */
export function editWorkflow({ image, instruction, seed }, { unet, vae, clip }) {
  const node = (class_type, inputs) => ({ class_type, inputs });
  return {
    1: node("UNETLoader", { unet_name: unet, weight_dtype: "default" }),
    2: node("CLIPLoader", { clip_name: clip, type: "flux2", device: "default" }),
    3: node("VAELoader", { vae_name: vae }),
    4: node("CLIPTextEncode", { text: instruction, clip: ["2", 0] }),
    5: node("ConditioningZeroOut", { conditioning: ["4", 0] }),
    6: node("LoadImage", { image }),
    7: node("ImageScaleToTotalPixels", {
      image: ["6", 0],
      upscale_method: "lanczos",
      megapixels: 1,
      resolution_steps: 16,
    }),
    8: node("GetImageSize", { image: ["7", 0] }),
    9: node("VAEEncode", { pixels: ["7", 0], vae: ["3", 0] }),
    10: node("ReferenceLatent", { conditioning: ["4", 0], latent: ["9", 0] }),
    11: node("ReferenceLatent", { conditioning: ["5", 0], latent: ["9", 0] }),
    12: node("CFGGuider", { model: ["1", 0], positive: ["10", 0], negative: ["11", 0], cfg: 1 }),
    13: node("Flux2Scheduler", { steps: 4, width: ["8", 0], height: ["8", 1] }),
    14: node("EmptyFlux2LatentImage", { width: ["8", 0], height: ["8", 1], batch_size: 1 }),
    15: node("KSamplerSelect", { sampler_name: "euler" }),
    16: node("RandomNoise", { noise_seed: seed }),
    17: node("SamplerCustomAdvanced", {
      noise: ["16", 0],
      guider: ["12", 0],
      sampler: ["15", 0],
      sigmas: ["13", 0],
      latent_image: ["14", 0],
    }),
    18: node("VAEDecode", { samples: ["17", 0], vae: ["3", 0] }),
    19: node("SaveImage", { images: ["18", 0], filename_prefix: "edit/image" }),
  };
}
