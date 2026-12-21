// MCP endpoint of the image: Streamable HTTP in front of comfyui-mcp (stdio child process).
// It adds what comfyui-mcp does not have: an allow list (policy.js) and real user approvals.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  acceptedContent,
  createMcpHandler,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  Server,
} from "@modelcontextprotocol/server";
import { describeManual, describeModel } from "./describe.js";
import { EDIT_TOOL, editWorkflow, findModels } from "./edit.js";
import { ALLOW, exposeTool, levelFor, MODEL } from "./policy.js";

const INFO = { name: "comfyui", title: "ComfyUI", version: "1.0.0" };
const CALL_TIMEOUT_MS = 10 * 60 * 1000;
const APPROVAL_TTL_S = 10 * 60;
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";

const INSTRUCTIONS = `Drives the user's own ComfyUI server.
Check what is installed first (list_local_models, get_workflow action:"list"). If another model would clearly serve the request better, look for it with download_model (search, search_civitai, resolve_missing), tell the user which one you picked, why and how big it is, then download it: the user is asked to approve. Prefer .safetensors or .gguf files.
Custom nodes always need the user's approval, and only load after the user restarts ComfyUI.
To edit an image the user gives you, first get it into ComfyUI. If you can run commands and have the file: POST it as multipart form field "image" to this server's address with /upload/image instead of /mcp, with the same headers as this MCP connection (never print them); the reply gives its name. Otherwise ask the user to drop it in the ComfyUI web page and tell you its name. Then call edit_image.`;

const text = (message, isError = false) => ({ content: [{ type: "text", text: message }], isError });

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
};
const fingerprint = (name, args) =>
  createHash("sha256").update(JSON.stringify([name, canonical(args)])).digest("hex");

const canAsk = (ctx) => Boolean((ctx.mcpReq.envelope?.[CAPABILITIES_KEY] ?? {}).elicitation);

/**
 * @param upstream  { listTools(), callTool(name, args, signal) }
 * @param comfyUrl  ComfyUI's address; enables edit_image and /upload/image
 * @param describe  (name, args, level) => Promise<string>, the text shown to the user
 */
export function createGateway({ upstream, describe, token, comfyUrl }) {
  const codec = createRequestStateCodec({ key: randomBytes(32), ttlSeconds: APPROVAL_TTL_S });
  // Pending approvals: each one works once, for the exact call that was shown.
  const pending = new Map();
  const codes = new Map();
  const remember = (map, key, value) => {
    const now = Date.now();
    for (const [k, v] of map) if (v.expires < now) map.delete(k);
    map.set(key, { value, expires: now + APPROVAL_TTL_S * 1000 });
  };
  const take = (map, key) => {
    const entry = map.get(key);
    map.delete(key);
    return entry && entry.expires >= Date.now() ? entry.value : undefined;
  };

  /** Resolves to undefined once approved, or to the result to send back instead. */
  async function approval(name, args, code, level, ctx) {
    const print = fingerprint(name, args);

    if (canAsk(ctx)) {
      const state = ctx.mcpReq.requestState();
      const answer = inputResponse(ctx.mcpReq.inputResponses, "approval");
      if (state?.id && answer.kind === "elicit") {
        if (take(pending, state.id) !== print) {
          return text("This approval has expired or was for another call. Nothing was done.", true);
        }
        const content = acceptedContent(ctx.mcpReq.inputResponses, "approval");
        if (answer.action === "accept" && content?.approve === true) return undefined;
        return text(
          answer.action === "cancel"
            ? "The user did not answer the approval request. Nothing was done."
            : "The user refused. Nothing was done; do not retry unless they ask.",
        );
      }
      const id = randomBytes(16).toString("hex");
      const message = await describe(name, args, level);
      remember(pending, id, print);
      return inputRequired({
        inputRequests: {
          approval: inputRequired.elicit({
            message,
            requestedSchema: {
              type: "object",
              properties: { approve: { type: "boolean", title: "Approve", default: true } },
            },
          }),
        },
        requestState: await codec.mint({ id }, ctx),
      });
    }

    if (level !== MODEL) {
      return text(
        "This needs the user's manual approval, and this client cannot show approval requests. " +
          "Nothing was done. The user can do it in ComfyUI-Manager, or connect with an up-to-date Claude app.",
        true,
      );
    }
    // Older clients cannot show a form: the details go through the conversation instead.
    if (code !== undefined && take(codes, code) === print) return undefined;
    const fresh = randomBytes(4).toString("hex");
    const message = await describe(name, args, level);
    remember(codes, fresh, print);
    return text(
      `NOT downloaded yet. Show this to the user and wait for their answer: ${message}\n\n` +
        `Only if they agree, call again with the same arguments plus confirmation_code:"${fresh}".`,
    );
  }

  async function editImage({ image, instruction, seed = randomInt(2 ** 47) }, signal) {
    if (![image, instruction].every((v) => typeof v === "string" && v.trim()) || !Number.isSafeInteger(seed) || seed < 0) {
      return text("edit_image needs image and instruction (text), and an optional seed (positive integer).", true);
    }
    const models = await findModels(comfyUrl);
    if (models.missing) {
      return text(
        `Not installed: ${models.missing.join("; ")}. Offer the user to download it with download_model, then try again.`,
        true,
      );
    }
    const workflow = editWorkflow({ image, instruction, seed }, models);
    return upstream.callTool("enqueue_workflow", { action: "enqueue", workflow }, signal);
  }

  const factory = () => {
    const server = new Server(INFO, {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      requestState: { verify: codec.verify },
    });
    server.setRequestHandler("tools/list", async () => ({
      tools: [...(await upstream.listTools()).map(exposeTool).filter(Boolean), ...(comfyUrl ? [EDIT_TOOL] : [])],
    }));
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const { name, arguments: input = {} } = request.params;
      const { confirmation_code: code, ...args } = input;
      if (comfyUrl && name === EDIT_TOOL.name) {
        return editImage(args, ctx.mcpReq.signal).catch((error) => text(`edit_image failed: ${error.message}`, true));
      }
      const level = levelFor(name, args);
      if (!level) return text(`"${name}"${args.action ? ` action:"${args.action}"` : ""} is disabled on this server.`, true);
      if (level !== ALLOW) {
        const blocked = await approval(name, args, code, level, ctx);
        if (blocked) return blocked;
      }
      return upstream.callTool(name, args, ctx.mcpReq.signal);
    });
    return server;
  };

  const log = (error) => console.error(`[mcp] ${error.message}`);
  const mcp = toNodeHandler(createMcpHandler(factory, { onerror: log }));

  const authorized = (req) => {
    if (!token) return true;
    const given = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? req.headers["x-api-key"] ?? "";
    const digest = (s) => createHash("sha256").update(String(s)).digest();
    return timingSafeEqual(digest(given), digest(token));
  };

  /** Stream an upload to ComfyUI, which stores it in its input directory. */
  function upload(req, res, reply) {
    const headers = { "content-type": req.headers["content-type"] };
    if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
    const forward = httpRequest(`${comfyUrl}/upload/image`, { method: "POST", headers }, (answer) => {
      res.writeHead(answer.statusCode, { "content-type": answer.headers["content-type"] ?? "text/plain" });
      answer.pipe(res);
    });
    forward.on("error", (error) => {
      log(error);
      if (!res.headersSent) reply(502, { error: "could not send the file to ComfyUI" });
      else res.destroy();
    });
    res.on("close", () => forward.destroy());
    req.pipe(forward);
  }

  return createServer((req, res) => {
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const path = req.url.split("?")[0];
    if (path === "/health") return reply(200, { status: "ok" });
    if (comfyUrl && path === "/upload/image") {
      if (!authorized(req)) return reply(401, { error: "invalid or missing token" });
      if (req.method !== "POST") return reply(405, { error: "use POST" }, { allow: "POST" });
      // Browsers can post forms to any site: only accept clients that are not web pages.
      if (req.headers.origin || req.headers["sec-fetch-site"]) return reply(403, { error: "not available to web pages" });
      if (!/^multipart\/form-data\b/i.test(req.headers["content-type"] ?? "")) {
        return reply(415, { error: 'send multipart/form-data with the file in the "image" field' });
      }
      return upload(req, res, reply);
    }
    if (path !== "/mcp") return reply(404, { error: "not found, the MCP endpoint is /mcp" });
    if (!authorized(req)) return reply(401, { error: "invalid or missing token" });
    Promise.resolve(mcp(req, res)).catch((error) => {
      log(error);
      if (!res.headersSent) reply(500, { error: "internal error" });
      else res.end();
    });
  });
}

/** comfyui-mcp over stdio. `onExit` runs when the child process goes away. */
export async function connectUpstream({ env, onExit }) {
  // The endpoint token is ours, and an API key would switch comfyui-mcp to Comfy Cloud.
  const { COMFYUI_MCP_HTTP_TOKEN, COMFYUI_API_KEY, ...childEnv } = env;
  const client = new Client(INFO);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(import.meta.resolve("comfyui-mcp"))],
    env: childEnv,
    stderr: "inherit",
  });
  await client.connect(transport);
  client.onclose = onExit;
  const { tools } = await client.listTools();
  return {
    listTools: async () => tools,
    callTool: (name, args, signal) => {
      // comfy-cli is not in the image: go through the ComfyUI-Manager API.
      const sent = name === "install_custom_node" ? { ...args, useCmCli: false } : args;
      return client.callTool(
        { name, arguments: sent },
        { signal, timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true },
      );
    },
    close: () => client.close(),
  };
}

if (import.meta.main) {
  const env = process.env;
  const port = Number(env.COMFYUI_MCP_PORT || 9100);
  const token = env.COMFYUI_MCP_HTTP_TOKEN?.trim() || undefined;
  const modelsDir = env.COMFYUI_PATH && `${env.COMFYUI_PATH}/models`;
  const upstream = await connectUpstream({
    env,
    onExit: () => {
      console.error("[mcp] comfyui-mcp stopped");
      process.exit(1);
    },
  });
  const describe = (name, args, level) =>
    level === MODEL ? describeModel(args, { env, modelsDir }) : describeManual(name, args);
  createGateway({ upstream, describe, token, comfyUrl: env.COMFYUI_URL }).listen(port, "0.0.0.0", () => {
    console.log(`[mcp] listening on port ${port}, path /mcp`);
    if (!token) {
      console.warn(
        "[mcp] no authentication (like ComfyUI itself): only publish this port on a trusted network or behind " +
          "an authenticating proxy, or set COMFYUI_MCP_HTTP_TOKEN.",
      );
    }
  });
}
