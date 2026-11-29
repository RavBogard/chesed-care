/**
 * Which revision of MCP a request speaks. One endpoint serves both eras:
 *
 * - legacy (2025-03-26 to 2025-11-25): an `initialize` handshake, then requests with
 *   an optional MCP-Protocol-Version header. Served exactly as before.
 * - modern (2026-07-28): no handshake; every request carries its protocol version in
 *   `params._meta` and mirrors it, the method and (for tools/call) the tool name in
 *   headers, which must agree with the body before anything runs.
 *
 * A request is modern when its body carries the `_meta` protocol-version claim, or
 * when its MCP-Protocol-Version header names 2026-07-28 or later. `initialize` is
 * always legacy, as is a body that is not a single request. PURE.
 */

export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const MODERN_VERSIONS = ["2026-07-28"] as const;
/** Every version this server speaks, newest first: what an unsupported-version error and server/discover name. */
export const ALL_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

const FIRST_MODERN = "2026-07-28";
export const VERSION_SHAPE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
export const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** JSON-RPC error codes the 2026-07-28 revision defines for a refused request (all sent with HTTP 400). */
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_VERSION = -32022;
export const INVALID_PARAMS = -32602;

export type Refusal = { code: number; message: string; data?: Record<string, unknown> };
export type Era = { era: "legacy" } | { era: "modern"; version: string } | { era: "modern"; refusal: Refusal };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A header value, Base64 sentinel decoded (=?base64?...?=), or null when absent or undecodable. */
export function headerValue(headers: Headers, name: string): string | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  const sentinel = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  if (!sentinel) return raw.startsWith("=?base64?") ? null : raw;
  const decoded = Buffer.from(sentinel[1], "base64").toString("utf8");
  // A value that does not round-trip was not valid Base64 or not UTF-8.
  return Buffer.from(decoded, "utf8").toString("base64").replace(/=+$/, "") === sentinel[1].replace(/=+$/, "") ? decoded : null;
}

const mismatch = (message: string): Era => ({ era: "modern", refusal: { code: HEADER_MISMATCH, message: `Header mismatch: ${message}` } });
const malformed = (message: string): Era => ({ era: "modern", refusal: { code: INVALID_PARAMS, message } });

export function decideEra(headers: Headers, body: unknown): Era {
  // Batches, non-objects, notifications and responses keep their legacy handling (refused, or 202).
  if (!isObject(body) || typeof body.method !== "string" || !Object.hasOwn(body, "id")) return { era: "legacy" };
  if (body.method === "initialize") return { era: "legacy" };
  const params = isObject(body.params) ? body.params : {};
  const meta = isObject(params._meta) ? params._meta : null;
  const claimed = meta !== null && Object.hasOwn(meta, META_VERSION);
  const header = headers.get("mcp-protocol-version");
  const headerModern = header !== null && VERSION_SHAPE.test(header) && header >= FIRST_MODERN;
  if (!claimed && !headerModern) return { era: "legacy" };

  // From here the request is modern, and refused with a modern error rather than served as legacy.
  if (header === null) return mismatch("the MCP-Protocol-Version header is required");
  if (!VERSION_SHAPE.test(header)) return mismatch("the MCP-Protocol-Version header is malformed");
  const claim = meta?.[META_VERSION];
  if (claimed && typeof claim !== "string") return malformed(`Invalid params: ${META_VERSION} must be a string`);
  if (claimed && header !== claim) return mismatch("the MCP-Protocol-Version header does not match the protocol version in _meta");
  // The header and the claim agree (or there is only the header): a version this server does not speak is
  // refused with the list it does, so the client can choose again, or fall back to initialize.
  if (!(MODERN_VERSIONS as readonly string[]).includes(header)) {
    const legacy = (LEGACY_VERSIONS as readonly string[]).includes(header);
    const message = legacy ? "Unsupported protocol version: 2025 versions are served after initialize, without a _meta protocol version" : "Unsupported protocol version";
    return { era: "modern", refusal: { code: UNSUPPORTED_VERSION, message, data: { supported: ALL_VERSIONS, requested: header } } };
  }
  if (!claimed) return malformed(`Invalid params: _meta must carry ${META_VERSION} and ${META_CAPABILITIES}`);
  if (!isObject(meta?.[META_CAPABILITIES])) return malformed(`Invalid params: _meta must carry ${META_CAPABILITIES}`);
  const version = header;

  const method = headers.get("mcp-method");
  if (method === null) return mismatch("the Mcp-Method header is required");
  if (method !== body.method) return mismatch("the Mcp-Method header does not match the method in the body");
  if (body.method === "tools/call") {
    const name = headerValue(headers, "mcp-name");
    if (name === null) return mismatch("the Mcp-Name header is required");
    if (name !== params.name) return mismatch("the Mcp-Name header does not match the tool name in the body");
  }
  return { era: "modern", version };
}
