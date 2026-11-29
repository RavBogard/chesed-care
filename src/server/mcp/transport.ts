/**
 * MCP over Streamable HTTP, stateless and JSON-only (the pattern of Daniel's other
 * connectors): each JSON-RPC request arrives by POST and is answered in one JSON
 * body. No session, no SSE stream, no batch and no server-initiated message, so
 * nothing leaves after the authorization check for that request.
 *
 * Two eras on the one endpoint (./era.ts): legacy requests are answered exactly as
 * they always were; modern (2026-07-28) requests get server/discover, results that
 * say their resultType and name the server, and list-cache hints (./list-cache.ts).
 */
import { z } from "zod";
import { AccessDenied } from "@/server/access/policy";
import { InvalidInput, NotFound } from "@/server/care/validate";
import { ALL_VERSIONS, LEGACY_VERSIONS, VERSION_SHAPE } from "./era";
import { sealResult, TIMED_OUT, TOOL_DEADLINE_MS, withDeadline } from "./guard";
import { INSTRUCTIONS, SERVER_INFO } from "./instructions";
import { DISCOVER_CACHE, TOOLS_LIST_CACHE } from "./list-cache";
import { TOOLS, type Tool, type ToolDeps } from "./tools";

/** The legacy versions: what initialize can agree on. */
export const SUPPORTED_VERSIONS = LEGACY_VERSIONS;
const DEFAULT_VERSION = "2025-06-18";
const NEWEST = [...SUPPORTED_VERSIONS].sort().at(-1)!;

/**
 * A legacy request's MCP-Protocol-Version header may proceed when it is supported, or well-formed and newer
 * (handled as the newest). A header of 2026-07-28 or later never gets here: it makes the request modern (./era.ts).
 */
export function protocolHeaderAccepted(value: string): boolean {
  return (SUPPORTED_VERSIONS as readonly string[]).includes(value) || (VERSION_SHAPE.test(value) && value > NEWEST);
}

type Id = string | number;
export type Rpc = { jsonrpc: "2.0"; id: Id | null } & ({ result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } });
export type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError: boolean };

const validId = (id: unknown): id is Id => (typeof id === "string" && id.length <= 200) || (typeof id === "number" && Number.isSafeInteger(id));
export const rpcError = (id: unknown, code: number, message: string, data?: Record<string, unknown>): Rpc => ({ jsonrpc: "2.0", id: validId(id) ? id : null, error: data ? { code, message, data } : { code, message } });
const rpcResult = (id: Id, result: unknown): Rpc => ({ jsonrpc: "2.0", id, result });
const refusal = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** What tools/list sends for each tool. */
export function describeTools(tools: readonly Tool[] = TOOLS) {
  return tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: z.toJSONSchema(t.input), annotations: { title: t.title, ...t.annotations } }));
}

/** A calm message for each kind of refusal, the same ones the web app shows. Never the input: it may be pastoral text. Never the error's own text either. */
function refusalFor(tool: Tool, error: unknown): ToolResult {
  if (error instanceof AccessDenied) return refusal("You do not have access to do that.");
  if (error instanceof InvalidInput) return refusal("Please check the values and try again.");
  if (error instanceof NotFound) return refusal("That could not be found. Find the person first, or it may have been closed or moved.");
  console.error("Connector tool failed", tool.name, error instanceof Error ? error.name : "unknown");
  return refusal("Something went wrong. Please try again.");
}

/** A read that ran out of time: it changed nothing, so it can simply be asked again. */
function timedOut(tool: Tool): ToolResult {
  console.error("Connector tool timed out", tool.name);
  return refusal("This took too long and was stopped. Please try again in a moment.");
}

/** Whether a tool only reads. Its annotations say so (READ in ./tools.ts); everything else writes. */
export const onlyReads = (tool: Tool): boolean => tool.annotations.readOnlyHint === true;

export async function callTool(tool: Tool, args: unknown, deps: ToolDeps, deadlineMs: number = TOOL_DEADLINE_MS): Promise<ToolResult> {
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) {
    // Field names only; a value could be a note.
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "arguments"))].join(", ");
    return refusal(`Please check these values and try again: ${fields}.`);
  }
  let out: unknown;
  try {
    // Started inside the try, so a tool that throws before its first await is caught the same way.
    const work = Promise.resolve().then(() => tool.run(deps, parsed.data as never));
    // A read may be cut short with a clean answer. A write is never answered while it is still running:
    // work left behind an answer can be frozen with a transaction open, where the platform's own limit
    // ends the whole call and the transaction rolls back.
    out = onlyReads(tool) ? await withDeadline(work, deadlineMs) : await work;
  } catch (error) {
    return refusalFor(tool, error);
  }
  if (out === TIMED_OUT) return timedOut(tool);
  const sealed = sealResult(out);
  if (sealed.ok) return { content: [{ type: "text", text: sealed.text }], structuredContent: sealed.structured, isError: false };
  if (sealed.reason === "size") return refusal("The result is too large; narrow the request.");
  // Never expected: a tool returned something that is not a plain object, or carried a server secret or a
  // private key. Nothing of it is sent, and asking again would give the same answer, so it does not say to.
  console.error("Connector result withheld", tool.name, sealed.reason);
  return refusal("This record could not be shown here. Open it in the app.");
}

/** Answer one JSON-RPC message for an authorised actor. Null: nothing to answer (a notification or a client response). */
export async function answerRpc(body: unknown, deps: ToolDeps, tools: readonly Tool[] = TOOLS, era: "legacy" | "modern" = "legacy"): Promise<Rpc | null> {
  if (Array.isArray(body)) return rpcError(null, -32600, "Batches are not accepted; send one request at a time.");
  if (!body || typeof body !== "object") return rpcError(null, -32600, "Invalid Request");
  const msg = body as Record<string, unknown>;
  if (msg.jsonrpc === "2.0" && !Object.hasOwn(msg, "method") && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) return null;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg.id, -32600, "Invalid Request");
  if (!Object.hasOwn(msg, "id")) return null;
  if (!validId(msg.id)) return rpcError(null, -32600, "Invalid Request");
  const id = msg.id;
  const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? (msg.params as Record<string, unknown>) : {};
  if (era === "modern") return answerModern(id, msg.method, params, deps, tools);
  switch (msg.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion = typeof asked === "string" && (SUPPORTED_VERSIONS as readonly string[]).includes(asked) ? asked : DEFAULT_VERSION;
      return rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: describeTools(tools) });
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, "Unknown tool");
      return rpcResult(id, await callTool(tool, params.arguments, deps));
    }
    default:
      return rpcError(id, -32601, "Method not found");
  }
}

/** Every modern result says it is complete and names the server. */
const modern = (id: Id, result: Record<string, unknown>): Rpc => rpcResult(id, { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": { name: SERVER_INFO.name, version: SERVER_INFO.version } } });

/**
 * A 2026-07-28 request whose headers already agree with its body (./era.ts). There is no initialize in this
 * revision: it is an unknown method here, as is anything else not below.
 */
async function answerModern(id: Id, method: string, params: Record<string, unknown>, deps: ToolDeps, tools: readonly Tool[]): Promise<Rpc> {
  switch (method) {
    case "server/discover":
      // No listChanged: this server sends no notifications.
      return modern(id, { supportedVersions: ALL_VERSIONS, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...DISCOVER_CACHE });
    case "ping":
      // Answered, so a client checking that the server is up does not read a 404 as down.
      return modern(id, {});
    case "tools/list":
      return modern(id, { tools: describeTools(tools), ...TOOLS_LIST_CACHE });
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, "Unknown tool");
      return modern(id, await callTool(tool, params.arguments, deps));
    }
    default:
      return rpcError(id, -32601, "Method not found");
  }
}
