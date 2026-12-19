import { DefaultExecutor } from "./default.mjs";
import { redactUpstreamText } from "../../lib/mask.mjs";

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

export function isCodexOAuth(node) {
  return node?.data?.authProvider === "codex-oauth" || node?.data?.provider === "codex";
}

// Only models marked responsesLite in the Codex registry use the prefix protocol.
const LITE_MODELS = new Set(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna"]);
const CODEX_CLI_VERSION = "0.177.1";
const CODEX_ALLOWED_FIELDS = new Set([
  "model", "input", "instructions", "tools", "tool_choice", "stream", "store",
  "reasoning", "service_tier", "include", "prompt_cache_key", "client_metadata",
  "text", "parallel_tool_calls",
]);
const CODEX_HOSTED_TOOLS = new Set([
  "image_generation", "web_search", "web_search_preview", "file_search",
  "computer", "computer_use_preview", "code_interpreter", "mcp", "local_shell", "tool_search",
]);
const SERVER_ITEM_ID = /^(rs|fc|resp|msg)_/;

function normalizeCodexInput(input, lite) {
  if (typeof input === "string") return [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }];
  if (!Array.isArray(input)) return [];
  return input.filter((item) => !(typeof item === "string" && SERVER_ITEM_ID.test(item))
    && !(item && typeof item === "object" && item.type === "item_reference")).map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const copy = { ...item };
    if (copy.role === "system" && (!copy.type || copy.type === "message")) copy.role = "developer";
    if (typeof copy.id === "string" && SERVER_ITEM_ID.test(copy.id)
      && !(lite && copy.role === "developer" && copy.id.startsWith("msg_"))) delete copy.id;
    return copy;
  });
}

function unsupportedPattern(pattern) {
  if (typeof pattern !== "string") return false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") {
      if (pattern[i + 2] === "{" && /[pP]/.test(pattern[i + 1])) return true;
      i++;
    } else if (pattern[i] === "]") inClass = false;
    else if (pattern[i] === "[") inClass = true;
    else if (!inClass && pattern[i] === "(" && /^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) return true;
  }
  return false;
}

// Only remove constraints rejected by Codex. Map keys and literal values are not keywords.
function cleanSchema(schema, map = false) {
  if (!schema || typeof schema !== "object") return schema;
  let result = schema;
  for (const key of Object.keys(schema)) {
    const value = schema[key];
    if (!map && ["default", "enum", "const", "examples"].includes(key)) continue;
    const remove = !map && (key === "uniqueItems" || (key === "pattern" && unsupportedPattern(value)));
    const next = remove ? undefined : cleanSchema(value, !map && ["properties", "$defs", "definitions", "patternProperties"].includes(key));
    if (next === value) continue;
    if (result === schema) result = Array.isArray(schema) ? schema.slice() : { ...schema };
    if (remove) delete result[key];
    else result[key] = next;
  }
  return result;
}

function normalizeCodexTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
    if (tool.type === "namespace" && Array.isArray(tool.tools)) {
      return { ...tool, tools: tool.tools.map(t => t?.parameters ? { ...t, parameters: cleanSchema(t.parameters) } : t) };
    }
    if (tool.type === "custom" || CODEX_HOSTED_TOOLS.has(tool.type)) return tool;
    if (tool.type !== "function") return null;
    const fn = tool.function && typeof tool.function === "object" ? { ...tool.function, ...tool } : tool;
    if (typeof fn.name !== "string" || !fn.name.trim()) return null;
    return { type: "function", name: fn.name.trim().slice(0, 128),
      ...(fn.description ? { description: fn.description } : {}),
      parameters: fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? cleanSchema(fn.parameters) : { type: "object", properties: {} },
      ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}) };
  }).filter(Boolean);
}

function normalizeEffort(model, effort) {
  if (LITE_MODELS.has(model) && (effort === "minimal" || effort === "none")) return "low";
  if (effort !== "ultra" && effort !== "max") return effort;
  if (effort === "ultra" && /^gpt-5\.6-(sol|terra)$/.test(model)) return effort;
  return /^gpt-(6[.-]|5\.6-)/.test(model) ? "max" : "xhigh";
}

export function transformCodexBody(model, body, mode = "auto") {
  const base = model.replace(/\[1m\]$/, "");
  const suffix = base.match(/-(none|minimal|low|medium|high|xhigh)$/);
  const upstream = (suffix ? base.slice(0, suffix.index) : base).replace(/^(gpt-5\.6-(?:sol|terra|luna))-review$/, "$1");
  const out = { model: upstream, stream: true, store: false };
  for (const key of CODEX_ALLOWED_FIELDS) if (!(key in out) && body[key] !== undefined) out[key] = body[key];
  if (out.service_tier !== "priority") delete out.service_tier;

  const prefixes = Array.isArray(body.input) ? body.input.filter(item => item?.type === "additional_tools") : [];
  const tools = normalizeCodexTools(body.tools);
  if (prefixes.length) {
    const names = new Set(tools.map(t => `${t.type}:${t.name ?? ""}`));
    for (const prefix of prefixes) {
      for (const tool of normalizeCodexTools(prefix.tools)) {
        const key = `${tool.type}:${tool.name ?? ""}`;
        if (!names.has(key)) tools.push(tool);
        names.add(key);
      }
    }
  }
  const lite = LITE_MODELS.has(upstream) && !tools.some(t => t.type === "web_search");
  const input = normalizeCodexInput(body.input, lite);
  out.input = prefixes.length ? input.filter(item => item?.type !== "additional_tools") : input;
  if (!out.input.length) out.input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "..." }] });
  if (out.tool_choice?.type === "function") {
    const name = out.tool_choice.name ?? out.tool_choice.function?.name;
    if (name && tools.some(t => t.name === name || t.tools?.some?.(sub => sub?.name === name))) out.tool_choice = { type: "function", name };
    else delete out.tool_choice;
  }
  const instructions = typeof body.instructions === "string" && body.instructions.trim() ? body.instructions : "You are a helpful assistant.";
  if (lite) {
    // Lite consumes instructions and tools from the cacheable input prefix. Never prepend twice.
    if (!prefixes.length) out.input.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] });
    out.input.unshift({ type: "additional_tools", role: "developer", tools });
    out.instructions = "";
    out.tools = null;
    out.tool_choice ||= "auto";
    out.parallel_tool_calls = false;
  } else {
    if (!prefixes.length) out.instructions = instructions;
    if (body.tools || prefixes.length) out.tools = tools;
    delete out.parallel_tool_calls;
  }

  if (mode === "off") {
    delete out.reasoning;
    if (Array.isArray(out.include)) {
      out.include = out.include.filter(item => item !== "reasoning.encrypted_content");
      if (!out.include.length) delete out.include;
    }
  } else {
    const requested = mode && mode !== "auto" ? mode : body.reasoning?.effort ?? body.reasoning_effort ?? suffix?.[1] ?? (lite ? "medium" : "low");
    const effort = normalizeEffort(upstream, requested);
    out.reasoning = { ...body.reasoning, effort };
    if (lite) out.reasoning.context = "all_turns";
    else {
      delete out.reasoning.context;
      out.reasoning.summary ||= "auto";
    }
    if (effort !== "none") out.include = ["reasoning.encrypted_content"];
  }
  return out;
}

export class CodexExecutor extends DefaultExecutor {
  buildUrl() { return CODEX_RESPONSES_URL; }

  buildHeaders(auth = null, contentType = null, extra = null) {
    const credentials = this.connection?.credentials;
    return {
      ...super.buildHeaders(auth, contentType, extra),
      ...(credentials?.accessToken ? { authorization: `Bearer ${credentials.accessToken}` } : {}),
      ...(credentials?.providerSpecificData?.chatgptAccountId ? { "chatgpt-account-id": credentials.providerSpecificData.chatgptAccountId } : {}),
      accept: "text/event-stream",
      "User-Agent": `codex_cli_rs/${CODEX_CLI_VERSION}`,
      version: CODEX_CLI_VERSION,
      originator: "codex_cli_rs",
    };
  }

  rateLimitIsPerAddress() { return false; }
  /**
   * The upstream body IS the diagnosis. The default executor keeps it; dropping it here is what
   * made every Codex failure read `Codex upstream HTTP 400` with no reason — and what made the
   * param-retry treat every Codex 400 as OPAQUE, so it always spent a retry. Bounded and
   * sanitized (lib/mask.mjs): a provider's prose is the one place a credential arrives as text.
   */
  errorMessage(status, text) {
    const body = redactUpstreamText(text, { max: 300 });
    return `Codex upstream HTTP ${status}${body ? `: ${body}` : ""}`;
  }

  execute({ model, body, headers, omitReasoning = false, ...rest }) {
    const out = transformCodexBody(model, body, omitReasoning ? "off" : this.node.data?.thinking);
    if (out.input[0]?.type === "additional_tools") headers = { ...headers, "x-openai-internal-codex-responses-lite": "true" };
    return super.execute({ ...rest, headers, model: out.model, body: out, stream: true });
  }
}
