import { DefaultExecutor } from "./default.mjs";
import { redactUpstreamText } from "../../lib/mask.mjs";

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

export function isCodexOAuth(node) {
  return node?.data?.authProvider === "codex-oauth" || node?.data?.provider === "codex";
}

// ChatGPT's Codex backend only accepts streaming Responses requests and does not
// support persistence or the public API's sampling/output-limit parameters.
//
// It also serves TWO shapes for a reasoning request, and the model decides which one it
// accepts — sending the other is a 400. The "lite" family (gpt-6.x sol/terra/luna) takes
// `{ effort, context: "all_turns" }`; every other codex model takes `{ effort, summary: "auto" }`.
// The set mirrors 9Router's registry (`open-sse/providers/registry/codex.js`,
// `responsesLite: true`), the same source the rest of this backend contract came from:
// astra, gpt-5.6-* and gpt-reserve are NOT lite.
const CODEX_LITE_RE = /^gpt-6(?:\.\d+)?-(?:sol|terra|luna)$|^gpt-6\.3-astra$/;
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

function normalizeCodexInput(input) {
  if (!Array.isArray(input)) return input;
  return input.filter((item) => !(typeof item === "string" && SERVER_ITEM_ID.test(item))
    && !(item && typeof item === "object" && item.type === "item_reference")).map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const copy = { ...item };
    if (copy.role === "system" && (!copy.type || copy.type === "message")) copy.role = "developer";
    if (typeof copy.id === "string" && SERVER_ITEM_ID.test(copy.id)) delete copy.id;
    return copy;
  });
}

function normalizeCodexTools(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
    if (tool.type === "namespace" || tool.type === "custom" || CODEX_HOSTED_TOOLS.has(tool.type)) return tool;
    if (tool.type !== "function") return null;
    const fn = tool.function && typeof tool.function === "object" ? tool.function : tool;
    if (typeof fn.name !== "string" || !fn.name.trim()) return null;
    return { type: "function", name: fn.name.trim().slice(0, 128),
      ...(fn.description ? { description: fn.description } : {}),
      parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} },
      ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}) };
  }).filter(Boolean);
}

export function transformCodexBody(model, body) {
  const { max_output_tokens, max_tokens, max_completion_tokens, temperature, top_p, reasoning_effort, ...rest } = body;
  const upstreamModel = model.replace(/\[1m\]$/, "").replace(/^(gpt-5\.6-(?:sol|terra|luna))-review$/, "$1");
  const out = { ...rest, model: upstreamModel, instructions: body.instructions || "You are a helpful assistant.", stream: true, store: false };
  out.input = normalizeCodexInput(out.input);
  if (out.tools) {
    out.tools = normalizeCodexTools(out.tools);
    if (out.tool_choice && typeof out.tool_choice === "object" && out.tool_choice.type === "function"
      && !out.tools.some((tool) => tool.name === out.tool_choice.name)) delete out.tool_choice;
  }

  // The backend refuses the OpenAI parameter name outright — measured on the wire:
  // `{"detail":"Unsupported parameter: reasoning_effort"}`. Its vocabulary is the Responses
  // one (`reasoning.effort` plus a summary or, on the lite family, a context), and the
  // translation tree re-emits the OpenAI name for this wire, so the conversion has to happen
  // here, at the boundary that knows which backend it is. Converted, never merely deleted:
  // dropping the field alone would stop asking for the reasoning the caller asked for,
  // silently. 9Router's codex executor does the same.
  const requested = out.reasoning?.effort ?? reasoning_effort;
  const effort = typeof requested === "string" && requested.toLowerCase() !== "none" ? requested : null;
  if (effort) {
    out.reasoning = CODEX_LITE_RE.test(upstreamModel)
      ? { effort, context: "all_turns", summary: out.reasoning?.summary ?? "auto" }
      : { ...(out.reasoning ?? {}), effort, summary: out.reasoning?.summary ?? "auto" };
  } else if (out.reasoning) {
    delete out.reasoning.effort;
    if (Object.keys(out.reasoning).length === 0) delete out.reasoning;
  }

  // With the store off nothing is kept server-side, so the reasoning a caller asks for can
  // only come back encrypted and be replayed on the next turn — which is what Codex itself
  // asks for with this `include`. Measured: a reasoning request without it is refused (400) by
  // the ChatGPT backend for every codex model and every effort value, while the same request
  // without reasoning succeeds. A request that asks for no reasoning is left untouched.
  if (out.reasoning && !(Array.isArray(out.include) && out.include.includes("reasoning.encrypted_content"))) {
    out.include = [...(Array.isArray(out.include) ? out.include : []), "reasoning.encrypted_content"];
  }
  for (const key of Object.keys(out)) if (!CODEX_ALLOWED_FIELDS.has(key)) delete out[key];
  return out;
}

export class CodexExecutor extends DefaultExecutor {
  buildUrl() { return CODEX_RESPONSES_URL; }

  buildHeaders(auth = null, contentType = null, extra = null) {
    const credentials = this.connection?.credentials;
    const model = this._codexModel || "";
    const lite = CODEX_LITE_RE.test(model);
    return {
      ...super.buildHeaders(auth, contentType, extra),
      ...(credentials?.accessToken ? { authorization: `Bearer ${credentials.accessToken}` } : {}),
      ...(credentials?.providerSpecificData?.chatgptAccountId ? { "chatgpt-account-id": credentials.providerSpecificData.chatgptAccountId } : {}),
      accept: "text/event-stream",
      "User-Agent": `codex_cli_rs/${CODEX_CLI_VERSION}`,
      version: CODEX_CLI_VERSION,
      ...(lite ? { "x-openai-internal-codex-responses-lite": "true" } : {}),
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

  execute({ model, body, ...rest }) {
    this._codexModel = model.replace(/\\[1m\\]$/, "");
    return super.execute({ ...rest, model, body: transformCodexBody(model, body), stream: true });
  }
}
