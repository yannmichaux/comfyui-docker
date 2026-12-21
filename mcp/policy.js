// What Claude may do through the MCP endpoint.
//
// This is an allow list: a tool or action that is not named here is hidden and refused,
// so upgrading comfyui-mcp can never silently expose something new.
//
//   ALLOW  runs directly
//   MODEL  the model is shown to the user, who approves the download
//   MANUAL the user has to approve; there is no way around it
export const ALLOW = "allow";
export const MODEL = "model";
export const MANUAL = "manual";

const actions = (level, names) => Object.fromEntries(names.split(" ").map((n) => [n, level]));

export const POLICY = {
  // Run workflows and follow them
  enqueue_workflow: actions(ALLOW, "enqueue rerun run_url template_schema run_template"),
  generate_image: actions(ALLOW, "image audio video controlnet ip_adapter regenerate upscale remove_background"),
  batch: actions(ALLOW, "submit status output wait"),
  queue: {
    ...actions(ALLOW, "list status get_workflow move edit cancel cancel_queued"),
    clear: MANUAL,
  },
  get_history: actions(ALLOW, "list diagnose stats suggest"),
  get_image: actions(
    ALLOW,
    "get view list_outputs convert analyze_color list_assets asset_metadata list_trash trash_outputs restore_outputs",
  ),
  // Only "stage": the other actions read any file of the container, or send outputs to a third party.
  upload_image: actions(ALLOW, "stage"),

  // Build and inspect workflows
  create_workflow: actions(ALLOW, "create modify validate node_info"),
  get_workflow: actions(ALLOW, "get list strip slice from_image analyze query prompt_director"),
  save_workflow: actions(ALLOW, "save lock verify_lock"),
  visualize_workflow: actions(ALLOW, "render render_hierarchical mermaid to_dsl from_dsl"),
  list_packs: {
    ...actions(
      ALLOW,
      "list read_workflow read_manifest list_templates check_runtime extract_deps skill_list skill_read",
    ),
    install_deps: MANUAL,
  },

  // Models
  download_model: {
    ...actions(ALLOW, "status cancel search search_civitai search_creators resolve_missing"),
    ...actions(MODEL, "download download_civitai"),
  },
  list_local_models: { ...actions(ALLOW, "list embeddings list_paths"), remove: MANUAL },
  model_metadata: actions(ALLOW, "read propose fetch_civitai"),

  // Custom nodes: third-party code running on the host
  search_custom_nodes: actions(ALLOW, "search details"),
  install_custom_node: {
    list: ALLOW,
    ...actions(MANUAL, "install update reinstall fix uninstall enable disable sync_deps"),
  },

  // Server
  get_system_stats: actions(ALLOW, "stats logs health"),
  get_defaults: actions(ALLOW, "get set get_ui"),
  // ComfyUI is PID 1 of the container: stopping it from here would stop the container.
  restart_comfyui: actions(ALLOW, "status"),
  clear_vram: ALLOW,
  calculate: ALLOW,
};

/** Level of a call, or undefined when it is not permitted. */
export function levelFor(name, args) {
  if (!Object.hasOwn(POLICY, name)) return undefined;
  const rule = POLICY[name];
  if (typeof rule === "string") return rule;
  const action = args?.action;
  return typeof action === "string" && Object.hasOwn(rule, action) ? rule[action] : undefined;
}

const NOTES = {
  [MODEL]:
    "asks the user to approve the model first (name, source, size, folder). Tell the user which model you picked and why before calling it.",
  [MANUAL]: "needs the user's manual approval.",
};

/** Restrict an upstream tool definition to what the policy permits; undefined hides it. */
export function exposeTool(tool) {
  if (!Object.hasOwn(POLICY, tool.name)) return undefined;
  const rule = POLICY[tool.name];
  const { name, title, description = "", inputSchema, annotations } = tool;
  if (typeof rule === "string") return { name, title, description, inputSchema, annotations };

  const schema = structuredClone(inputSchema);
  const upstream = schema.properties?.action?.enum;
  if (!Array.isArray(upstream)) return undefined;
  const allowed = upstream.filter((a) => Object.hasOwn(rule, a));
  schema.properties.action.enum = allowed;

  const notes = [`Actions available on this server: ${allowed.join(", ")}. Any other action mentioned below is disabled.`];
  for (const [level, note] of Object.entries(NOTES)) {
    const gated = allowed.filter((a) => rule[a] === level);
    if (gated.length) notes.push(`${gated.map((a) => `action:"${a}"`).join(", ")} ${note}`);
  }
  if (Object.values(rule).includes(MODEL)) {
    schema.properties.confirmation_code = {
      type: "string",
      description: "Only when a previous reply gave you a code, and only after the user has agreed to that download.",
    };
  }
  return { name, title, description: `${notes.join("\n")}\n\n${description}`, inputSchema: schema, annotations };
}
