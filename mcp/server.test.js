import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describeManual, describeModel } from "./describe.js";
import { createGateway } from "./server.js";

const tool = (name, actions) => ({
  name,
  description: `${name} upstream`,
  inputSchema: {
    type: "object",
    properties: { action: { type: "string", enum: actions }, url: { type: "string" }, id: { type: "string" } },
  },
});
const calls = [];
const upstream = {
  listTools: async () => [
    tool("download_model", ["search", "download", "brand_new"]),
    tool("install_custom_node", ["list", "install"]),
    tool("runpod", ["create"]),
  ],
  callTool: async (name, args) => {
    calls.push({ name, args });
    return { content: [{ type: "text", text: "done" }] };
  },
};
const DOWNLOAD = {
  name: "download_model",
  arguments: { action: "download", url: "https://example.com/a.safetensors", target_subfolder: "vae" },
};
const INSTALL = { name: "install_custom_node", arguments: { action: "install", id: "some-pack" } };

let http, url;
const listen = async (options = {}) => {
  const server = createGateway({
    upstream,
    describe: async (name, args, level) => `${level}: ${name} ${args.url ?? args.id}`,
    ...options,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return [server, new URL(`http://127.0.0.1:${server.address().port}/mcp`)];
};
before(async () => ([http, url] = await listen()));
after(() => (http.closeAllConnections(), http.close()));
beforeEach(() => (calls.length = 0));

async function connect({ answer, version = "2026-07-28" } = {}) {
  const client = new Client(
    { name: "test", version: "1" },
    {
      capabilities: answer ? { elicitation: { form: {} } } : {},
      versionNegotiation: { mode: version === "2026-07-28" ? { pin: version } : "legacy" },
    },
  );
  const asked = [];
  if (answer) {
    client.setRequestHandler("elicitation/create", async (request) => {
      asked.push(request.params.message);
      return answer;
    });
  }
  await client.connect(new StreamableHTTPClientTransport(url));
  return { client, asked };
}
const said = (result) => result.content[0].text;

test("only the allow list is exposed", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["download_model", "install_custom_node"]);
  assert.deepEqual(tools[0].inputSchema.properties.action.enum, ["search", "download"]);
  await client.close();
});

test("disabled tools and actions never reach upstream", async () => {
  const { client } = await connect({ answer: { action: "accept", content: { approve: true } } });
  for (const call of [
    { name: "runpod", arguments: { action: "create" } },
    { name: "download_model", arguments: { action: "brand_new" } },
    { name: "download_model", arguments: {} },
    { name: "constructor", arguments: {} },
    { name: "download_model", arguments: { action: "constructor" } },
  ]) {
    assert.equal((await client.callTool(call)).isError, true);
  }
  assert.equal(calls.length, 0);
  await client.close();
});

test("searching does not ask", async () => {
  const { client, asked } = await connect({ answer: { action: "decline" } });
  await client.callTool({ name: "download_model", arguments: { action: "search" } });
  assert.equal(calls.length, 1);
  assert.equal(asked.length, 0);
  await client.close();
});

for (const call of [DOWNLOAD, INSTALL]) {
  test(`${call.name}: runs once approved, after showing the details`, async () => {
    const { client, asked } = await connect({ answer: { action: "accept", content: { approve: true } } });
    assert.equal(said(await client.callTool(call)), "done");
    assert.match(asked[0], /example\.com\/a\.safetensors|some-pack/);
    assert.deepEqual(calls, [{ name: call.name, args: call.arguments }]);
    await client.close();
  });

  for (const answer of [
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: { approve: false } },
    { action: "accept", content: {} },
  ]) {
    test(`${call.name}: ${JSON.stringify(answer)} does nothing`, async () => {
      const { client } = await connect({ answer });
      await client.callTool(call);
      assert.equal(calls.length, 0);
      await client.close();
    });
  }
}

/** Raw 2026-07-28 call, to play a client that forges or replays approvals. */
let rpcId = 0;
async function raw(call, extra = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": call.name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: {
        ...call,
        ...extra,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "raw", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
        },
      },
    }),
  });
  return res.json();
}
const YES = { approval: { action: "accept", content: { approve: true } } };

test("an approval cannot be forged, reused, or moved to another call", async () => {
  await raw(INSTALL, { inputResponses: YES });
  await raw(INSTALL, { inputResponses: YES, requestState: "forged" });
  assert.equal(calls.length, 0);

  const first = await raw(INSTALL);
  assert.equal(first.result.resultType, "input_required");
  const { requestState } = first.result;
  const other = { ...INSTALL, arguments: { action: "install", id: "evil-pack" } };
  await raw(other, { inputResponses: YES, requestState });
  assert.equal(calls.length, 0);

  const second = await raw(INSTALL);
  await raw(INSTALL, { inputResponses: YES, requestState: second.result.requestState });
  assert.equal(calls.length, 1);
  await raw(INSTALL, { inputResponses: YES, requestState: second.result.requestState });
  assert.equal(calls.length, 1);
});

for (const version of ["2026-07-28", "legacy"]) {
  test(`without forms (${version}): nodes are refused, models are shown first`, async () => {
    const { client } = await connect({ version });
    assert.equal((await client.callTool(INSTALL)).isError, true);
    const withCode = (call, confirmation_code) => ({ ...call, arguments: { ...call.arguments, confirmation_code } });
    await client.callTool(withCode(INSTALL, "00000000"));
    await client.callTool(withCode(DOWNLOAD, "00000000"));
    assert.equal(calls.length, 0);

    const shown = said(await client.callTool(DOWNLOAD));
    assert.match(shown, /example\.com\/a\.safetensors/);
    const code = shown.match(/confirmation_code:"(\w+)"/)[1];
    assert.equal(said(await client.callTool(withCode(DOWNLOAD, code))), "done");
    assert.deepEqual(calls, [{ name: "download_model", args: DOWNLOAD.arguments }]);
    await client.callTool(withCode(DOWNLOAD, code));
    assert.equal(calls.length, 1);
    await client.close();
  });
}

test("HTTP: token, content type, paths", async () => {
  const [server, secured] = await listen({ token: "s3cret" });
  const post = (headers) => fetch(secured, { method: "POST", headers, body: "{}" }).then((r) => r.status);
  assert.equal(await post({}), 401);
  assert.equal(await post({ authorization: "Bearer nope" }), 401);
  assert.notEqual(await post({ authorization: "Bearer s3cret" }), 401);
  assert.notEqual(await post({ "x-api-key": "s3cret" }), 401);
  // A web page can only send this without a CORS preflight, which is never granted here.
  assert.equal(await post({ authorization: "Bearer s3cret", "content-type": "text/plain" }), 415);
  assert.equal((await fetch(new URL("/health", secured))).status, 200);
  assert.equal((await fetch(new URL("/other", secured))).status, 404);
  server.closeAllConnections();
  server.close();
});

test("model details: size, folder, source without its query, format warning", async () => {
  const fetchImpl = async () => new Response(null, { status: 302, headers: { "x-linked-size": "12300000000" } });
  const args = { action: "download", target_subfolder: "checkpoints" };
  const good = await describeModel(
    { ...args, url: "https://huggingface.co/a/b/resolve/main/m.safetensors?token=SECRET" },
    { env: {}, fetchImpl },
  );
  assert.match(good, /m\.safetensors • Size: 12\.3 GB • Folder: models\/checkpoints • Source: https:\/\/huggingface\.co/);
  assert.doesNotMatch(good, /SECRET|WARNING/);
  const bad = await describeModel({ ...args, url: "https://example.com/m.ckpt" }, { env: {}, fetchImpl });
  assert.match(bad, /Size: unknown.*WARNING: not a \.safetensors/);
});

test("model details: CivitAI names come from CivitAI", async () => {
  const fetchImpl = async () =>
    Response.json({ name: "v2", model: { name: "Nice LoRA" }, files: [{ primary: true, name: "nice.safetensors", sizeKB: 1000 }] });
  const shown = await describeModel(
    { action: "download_civitai", model_version_id: 7, target_subfolder: "loras" },
    { env: {}, fetchImpl },
  );
  assert.match(shown, /Nice LoRA \/ v2 \(nice\.safetensors\) • Size: 1 MB • Folder: models\/loras/);
});

test("custom node details show every argument on one line", () => {
  const shown = describeManual("install_custom_node", { action: "install", id: "a\nb", ref: "main" });
  assert.match(shown, /third-party code/);
  assert.match(shown, /id: a b • ref: main/);
});

/** A gateway in front of a fake ComfyUI. */
async function withComfy(models, run, options = {}) {
  const uploads = [];
  const comfy = createServer(async (req, res) => {
    const folder = req.url.match(/^\/models\/(\w+)$/)?.[1];
    if (folder) return res.end(JSON.stringify(models[folder] ?? []));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), {
      headers: { "content-type": req.headers["content-type"] },
    }).formData();
    const file = form.get("image");
    uploads.push({ url: req.url, headers: req.headers, bytes: Buffer.from(await file.arrayBuffer()) });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: file.name, subfolder: "", type: "input" }));
  });
  await new Promise((r) => comfy.listen(0, "127.0.0.1", r));
  const [server, address] = await listen({ comfyUrl: `http://127.0.0.1:${comfy.address().port}`, ...options });
  try {
    await run(address, uploads);
  } finally {
    for (const s of [server, comfy]) {
      s.closeAllConnections();
      s.close();
    }
  }
}
const KLEIN = {
  diffusion_models: ["wan.safetensors", "flux-2-klein-base-4b.safetensors", "flux-2-klein-4b.safetensors"],
  vae: ["ae.safetensors", "flux2-vae.safetensors"],
  text_encoders: ["qwen_3_8b.safetensors", "qwen_3_4b.safetensors"],
};
async function edit(address, args) {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(new StreamableHTTPClientTransport(address));
  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === "edit_image"));
  const result = await client.callTool({ name: "edit_image", arguments: args });
  await client.close();
  return result;
}

test("edit_image queues an edit with the installed models", () =>
  withComfy(KLEIN, async (address) => {
    assert.equal(said(await edit(address, { image: "a.png", instruction: "make it blue", seed: 7 })), "done");
    assert.equal(calls[0].name, "enqueue_workflow");
    assert.equal(calls[0].args.action, "enqueue");
    const nodes = Object.values(calls[0].args.workflow);
    const inputs = (type) => nodes.find((n) => n.class_type === type).inputs;
    assert.equal(inputs("UNETLoader").unet_name, "flux-2-klein-4b.safetensors");
    assert.equal(inputs("CLIPLoader").clip_name, "qwen_3_4b.safetensors");
    assert.equal(inputs("VAELoader").vae_name, "flux2-vae.safetensors");
    assert.equal(inputs("LoadImage").image, "a.png");
    assert.equal(inputs("CLIPTextEncode").text, "make it blue");
    assert.equal(inputs("RandomNoise").noise_seed, 7);
  }));

test("edit_image: bad arguments and missing models queue nothing", async () => {
  await withComfy(KLEIN, async (address) => {
    assert.equal((await edit(address, { image: "a.png" })).isError, true);
    assert.equal((await edit(address, { image: "a.png", instruction: "x", seed: -1 })).isError, true);
  });
  await withComfy({ vae: KLEIN.vae }, async (address) => {
    const result = await edit(address, { image: "a.png", instruction: "x" });
    assert.equal(result.isError, true);
    assert.match(said(result), /Klein.*text encoder/);
  });
  assert.equal(calls.length, 0);
});

test("/upload/image passes the file on, but not the credentials", () =>
  withComfy(
    KLEIN,
    async (address, uploads) => {
      const file = Buffer.alloc(3_000_000, 7);
      const type = "multipart/form-data; boundary=X";
      const form = Buffer.concat([
        Buffer.from('--X\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n'),
        file,
        Buffer.from("\r\n--X--\r\n"),
      ]);
      // fetch() adds browser headers, which this endpoint refuses.
      const send = (headers, method = "POST") =>
        new Promise((resolve, reject) => {
          const req = request(new URL("/upload/image", address), { method, headers }, async (res) => {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
          });
          req.on("error", reject);
          req.end(method === "POST" && headers["content-type"] === type && headers.ok ? form : undefined);
        });
      const auth = { authorization: "Bearer s3cret", "content-type": type };
      assert.equal((await send({ "content-type": type })).status, 401);
      assert.equal((await send({ ...auth, origin: "https://evil.example" })).status, 403);
      assert.equal((await send({ ...auth, "sec-fetch-site": "cross-site" })).status, 403);
      assert.equal((await send({ ...auth, "content-type": "text/plain" })).status, 415);
      assert.equal((await send(auth, "GET")).status, 405);
      assert.equal(uploads.length, 0);

      const sent = await send({ ...auth, ok: "1" });
      assert.deepEqual([sent.status, sent.body.name], [200, "a.png"]);
      assert.equal(uploads[0].url, "/upload/image");
      assert.ok(uploads[0].bytes.equals(file));
      assert.equal(uploads[0].headers.authorization, undefined);
    },
    { token: "s3cret" },
  ));
