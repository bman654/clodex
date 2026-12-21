// A translated request that exists only for one of Anthropic's server-side tools, refused before
// dispatch.
//
// Claude Code runs WebSearch as a separate request whose one tool is the server-side `web_search`
// (`{type: "web_search_20250305", name: "web_search", max_uses: 8}`: a `type` and no `input_schema`).
// It asks for `tool_choice: {type: "tool", name: "web_search"}`, but 2.1.352 sends `{type: "auto"}`
// instead whenever it considers thinking active, which it did for every model tried. Only
// Anthropic's API can run the tool, and a translated route cannot offer it to the provider:
// `translateTools` keeps only tools it can describe. The provider then got a request with no tools
// and answered in plain text, which Claude Code reported as search results (#387). Refusing the
// request turns it into an error Claude Code shows the model.
import { refusal } from '../claude-mod/hooks/tag.js';
import { isTranslatableTool } from './sdk-adapter.js';

/** A server tool a translated route cannot offer, as the request declared it. */
export interface ServerTool {
  name: string;
  /** The server tool's versioned type, e.g. `web_search_20250305`, when the request gave one. */
  type?: string;
}

type ToolRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ToolRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Anthropic's server-side web search, any version. */
export function isWebSearchTool(tool: { type?: unknown }): boolean {
  return typeof tool.type === 'string' && tool.type.startsWith('web_search_');
}

function serverTool(tool: ToolRecord, name: string): ServerTool {
  return typeof tool.type === 'string' ? { name, type: tool.type } : { name };
}

/**
 * The server tool this request cannot do without, when a translated route cannot offer it:
 * - a choice that forces a tool naming only server tools, whatever else the request carries;
 * - otherwise, unless the choice is `none`, a request whose every tool is a server tool and one of
 *   them is web search — Claude Code's WebSearch request once its forced choice is demoted.
 * Left alone: a forced choice naming no tool in the request (the client's error, as before), and a
 * server tool on a request that also carries tools the provider gets (a main-loop turn listing the
 * advisor), which only loses a tool the model was free not to call.
 */
export function requiredServerTool(body: unknown): ServerTool | undefined {
  if (!isRecord(body) || !Array.isArray(body.tools)) return undefined;
  const tools = body.tools.filter(isRecord);
  const choice = isRecord(body.tool_choice) ? body.tool_choice : undefined;
  if (choice?.type === 'tool') {
    const { name } = choice;
    if (typeof name !== 'string') return undefined;
    const named = tools.filter(tool => tool.name === name);
    const [first] = named;
    return first && !named.some(tool => isTranslatableTool(tool)) ? serverTool(first, name) : undefined;
  }
  if (choice?.type === 'none' || tools.length !== body.tools.length) return undefined;
  if (tools.some(tool => isTranslatableTool(tool))) return undefined;
  const search = tools.find(tool => isWebSearchTool(tool));
  return search && typeof search.name === 'string' ? serverTool(search, search.name) : undefined;
}

/**
 * The 400 text: what the model cannot do, why, and what to do instead of retrying. Built with
 * `refusal`, so an alias that reads like an error Claude Code reacts to (a `context_length_exceeded`
 * alias) cannot turn the refusal into that error. Claude Code's own tool is named as written; any
 * other name is quoted like an id.
 */
export function serverToolRefusal(model: string, tool: ServerTool): string {
  return refusal(q => {
    const [subject, needs, instead] = isWebSearchTool(tool)
      ? ['WebSearch is', "it needs Anthropic's server-side web_search tool", 'Do not retry WebSearch on this model']
      : [`The "${q(tool.name)}" tool is`, "it is one of Anthropic's server-side tools", 'Do not retry it on this model'];
    return `${subject} unavailable on ${q(model)} through clodex: ${needs}, which only Anthropic's API can `
      + `run, and clodex sends ${q(model)} to another provider. clodex refused the request rather than let `
      + `the model answer without the tool. ${instead}; tell the user it is unavailable here.`;
  });
}
