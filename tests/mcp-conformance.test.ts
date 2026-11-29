import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/server/access/policy";
import { createCareItem } from "@/server/care/care-items";
import { contactLog, users } from "@/server/db/schema";
import type { Db } from "@/server/db/types";
import type { SalesforceClient, SfRow } from "@/server/salesforce/client";
import { ACCOUNT, addActor, CONTACT, team, testDb } from "./support/db";

// The conformance list shared with the other hand-written connectors, by number, run against the real
// exported /api/mcp route in both eras. Only the store behind it is replaced: the token lookup (which
// sign-in identity a bearer belongs to) and Salesforce. The allowlist, the access rules and the database
// (PGlite) are real. Numbers 11 (confirmations) and 13 (registration by metadata document) are not built
// here; 12 (iss on the redirect, and the metadata flag) is in tests/mcp-oauth.test.ts.
const state = vi.hoisted(() => ({ db: null as unknown, tokens: new Map<string, { email: string; name: string | null }>() }));
vi.mock("@/server/db/client", () => ({ getDb: () => state.db }));
vi.mock("@/server/mcp/token", () => ({ resolveConnectorToken: async (token: string) => state.tokens.get(token) ?? null }));
const ruth: SfRow = { Id: CONTACT, Name: "Ruth Cohen", FirstName: "Ruth", MobilePhone: "(314) 555-0101", npsp__Deceased__c: false, AccountId: ACCOUNT, Account: { Name: "Cohen Household", cs_Member__c: true } };
vi.mock("@/server/salesforce", () => ({
  getSalesforce: (): SalesforceClient => ({
    async query(soql) {
      if (soql.includes("WHERE Id = '")) return soql.includes(CONTACT.slice(0, 15)) ? [ruth] : [];
      if (soql.includes("WHERE AccountId")) return [ruth];
      return [];
    },
  }),
}));

import { DELETE as mcpDelete, GET as mcpGet, POST as mcp } from "@/app/api/mcp/route";
import { ALL_VERSIONS } from "@/server/mcp/era";
import { INSTRUCTIONS } from "@/server/mcp/instructions";
import { TOOLS } from "@/server/mcp/tools";
import { describeTools } from "@/server/mcp/transport";

const URL_ = "https://care.example.test/api/mcp";
const MODERN = "2026-07-28";
const tokenOf = (a: Actor) => `token-for-${a.email.replace(/[^a-z0-9]/g, "-")}`;
let db: Db;
let t: Awaited<ReturnType<typeof team>>;
let n = 0;

type Reply = { status: number; headers: Headers; raw: string; body: Record<string, unknown> | null };
type Who = Actor | null | "garbage";

async function send(who: Who, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const auth: Record<string, string> = who === null ? {} : { authorization: who === "garbage" ? "Bearer not-a-real-token-at-all" : `Bearer ${tokenOf(who)}` };
  const res = await mcp(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...auth, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  const raw = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, raw, body: parsed };
}

const meta = (version = MODERN) => ({ "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "0" } });

/** A 2025-era request: no _meta claim, an optional version header. */
function legacy(who: Who, method: string, params?: Record<string, unknown>, headers: Record<string, string> = {}) {
  return send(who, { jsonrpc: "2.0", id: ++n, method, ...(params ? { params } : {}) }, headers);
}

/** A well-formed 2026-07-28 request: the _meta claim and the three headers, each of which `over` can change or drop (null). */
function modern(who: Who, method: string, params: Record<string, unknown> = {}, over: Record<string, string | null> = {}, metaOver?: Record<string, unknown> | null) {
  const headers: Record<string, string | null> = { "mcp-protocol-version": MODERN, "mcp-method": method, ...(method === "tools/call" ? { "mcp-name": String(params.name) } : {}), ...over };
  const kept = Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== null));
  const m = metaOver === null ? {} : { _meta: { ...meta(), ...metaOver } };
  return send(who, { jsonrpc: "2.0", id: ++n, method, params: { ...params, ...m } }, kept);
}

const errorOf = (r: Reply) => (r.body?.error ?? null) as { code: number; message: string; data?: Record<string, unknown> } | null;
const resultOf = (r: Reply) => r.body?.result as Record<string, unknown>;

beforeAll(() => {
  process.env.BETTER_AUTH_URL = "https://care.example.test";
  process.env.OWNER_EMAILS = "owner@example.test";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T16:00:00Z"));
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(async () => {
  db = await testDb();
  state.db = db;
  t = await team(db);
  state.tokens.clear();
  for (const a of Object.values(t)) state.tokens.set(tokenOf(a), { email: a.email, name: a.name });
});

describe("the shared conformance list, both eras", () => {
  it("1. initialize echoes each 2025 version and answers an unknown one with the default; it is always the legacy handshake", async () => {
    for (const v of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      expect(resultOf(await legacy(t.clergy, "initialize", { protocolVersion: v, capabilities: {}, clientInfo: { name: "x", version: "0" } }))).toMatchObject({ protocolVersion: v });
    }
    const unknown = await legacy(t.clergy, "initialize", { protocolVersion: "2030-01-01", capabilities: {}, clientInfo: { name: "x", version: "0" } });
    expect(resultOf(unknown)).toEqual({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "crc-care", title: "CRC Care", version: "1.0.0" }, instructions: INSTRUCTIONS });
    // With a 2026 header, or even a _meta claim, initialize is still answered as the legacy handshake, exactly as before.
    const withHeader = await legacy(t.clergy, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "0" } }, { "mcp-protocol-version": MODERN });
    expect(withHeader.status).toBe(200);
    expect(resultOf(withHeader)).toMatchObject({ protocolVersion: "2025-11-25" });
    const withClaim = await legacy(t.clergy, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, _meta: meta() });
    expect(resultOf(withClaim)).toMatchObject({ protocolVersion: "2025-11-25" });
    expect(resultOf(withClaim).resultType).toBeUndefined();
  });

  it("2. tools/call with no initialize works in both eras", async () => {
    const old = resultOf(await legacy(t.clergy, "tools/call", { name: "care_today", arguments: {} }));
    expect(old.isError).toBe(false);
    expect(old.resultType).toBeUndefined();
    const now = await modern(t.clergy, "tools/call", { name: "care_today", arguments: {} });
    expect(now.status).toBe(200);
    expect(resultOf(now)).toMatchObject({ resultType: "complete", isError: false, _meta: { "io.modelcontextprotocol/serverInfo": { name: "crc-care", version: "1.0.0" } } });
    expect(resultOf(now).structuredContent).toEqual(old.structuredContent);
    expect(resultOf(now).content).toEqual(old.content);
  });

  it("3. the version header: legacy rules unchanged below 2026-07-28; from 2026-07-28 on, an unsupported version is refused with the list", async () => {
    // Legacy, as before: absent, each supported, and a well-formed later one before 2026-07-28 pass.
    for (const headers of [{} as Record<string, string>, { "mcp-protocol-version": "2025-11-25" }, { "mcp-protocol-version": "2025-06-18" }, { "mcp-protocol-version": "2025-03-26" }, { "mcp-protocol-version": "2026-01-15" }]) {
      const r = await legacy(t.clergy, "tools/list", undefined, headers);
      expect(r.status).toBe(200);
      expect(resultOf(r).ttlMs).toBeUndefined();
    }
    // Legacy, as before: malformed, older, or between two supported versions: 400 with the old message.
    for (const v of ["2025-6-18", "latest", "2024-11-05", "2025-07-01"]) {
      const r = await legacy(t.clergy, "tools/list", undefined, { "mcp-protocol-version": v });
      expect(r.status).toBe(400);
      expect(errorOf(r)).toMatchObject({ code: -32000 });
    }
    // Changed: a later version than this server speaks is no longer served as 2025-11-25.
    for (const v of ["2026-08-01", "2027-01-01"]) {
      const bare = await legacy(t.clergy, "tools/list", undefined, { "mcp-protocol-version": v });
      expect(bare.status).toBe(400);
      expect(errorOf(bare)).toEqual({ code: -32022, message: "Unsupported protocol version", data: { supported: ALL_VERSIONS, requested: v } });
      const claimed = await modern(t.clergy, "tools/list", {}, { "mcp-protocol-version": v }, { "io.modelcontextprotocol/protocolVersion": v });
      expect(claimed.status).toBe(400);
      expect(errorOf(claimed)).toMatchObject({ code: -32022, data: { supported: ALL_VERSIONS, requested: v } });
    }
    expect(ALL_VERSIONS).toEqual(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);
    // A 2025 version claimed in _meta: modern, so refused, and told why.
    const old = await modern(t.clergy, "tools/list", {}, { "mcp-protocol-version": "2025-11-25" }, { "io.modelcontextprotocol/protocolVersion": "2025-11-25" });
    expect(errorOf(old)).toMatchObject({ code: -32022 });
    // 2026-07-28 with no _meta claim at all: malformed.
    const noClaim = await legacy(t.clergy, "tools/list", undefined, { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" });
    expect(noClaim.status).toBe(400);
    expect(errorOf(noClaim)).toMatchObject({ code: -32602 });
  });

  it("4. modern headers must agree with the body, and nothing runs when they do not", async () => {
    const write = { name: "care_log_contact", arguments: { contactId: CONTACT, kind: "call", note: "Words of a visit" } };
    const refusals: [Record<string, string | null>, Record<string, unknown> | null | undefined, number][] = [
      [{ "mcp-method": null }, undefined, -32020],
      [{ "mcp-method": "tools/list" }, undefined, -32020],
      [{ "mcp-name": null }, undefined, -32020],
      [{ "mcp-name": "care_today" }, undefined, -32020],
      [{ "mcp-name": "=?base64?bm90LWJhc2U2NA?=x" }, undefined, -32020],
      [{ "mcp-protocol-version": null }, undefined, -32020],
      [{ "mcp-protocol-version": "2026-7-28" }, undefined, -32020],
      [{}, { "io.modelcontextprotocol/protocolVersion": "2026-08-01" }, -32020],
      [{}, { "io.modelcontextprotocol/protocolVersion": 20260728 }, -32602],
      [{}, { "io.modelcontextprotocol/clientCapabilities": undefined }, -32602],
    ];
    for (const [over, metaOver, code] of refusals) {
      const r = await modern(t.clergy, "tools/call", write, over, metaOver);
      expect(r.status, JSON.stringify(over) + JSON.stringify(metaOver)).toBe(400);
      expect(errorOf(r)?.code).toBe(code);
      expect(r.body?.id).toBe(n);
      expect(r.raw).not.toContain("Words of a visit");
    }
    expect(await db.select().from(contactLog)).toHaveLength(0);
    // A Base64-encoded Mcp-Name is decoded before it is compared.
    const encoded = await modern(t.clergy, "tools/call", { name: "care_today", arguments: {} }, { "mcp-name": `=?base64?${Buffer.from("care_today").toString("base64")}?=` });
    expect(resultOf(encoded)).toMatchObject({ resultType: "complete", isError: false });
    // And the same call with agreeing headers does run.
    const ran = await modern(t.clergy, "tools/call", write);
    expect(resultOf(ran)).toMatchObject({ isError: false });
    expect(await db.select().from(contactLog)).toHaveLength(1);
  });

  it("5. server/discover names the versions, the capabilities (no list-changed), the instructions and the server; it needs a token, as initialize does", async () => {
    const r = await modern(t.carer, "server/discover");
    expect(r.status).toBe(200);
    expect(resultOf(r)).toEqual({
      resultType: "complete",
      supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      ttlMs: 3_600_000,
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "crc-care", version: "1.0.0" } },
    });
    for (const who of [null, "garbage"] as const) {
      const out = await modern(who, "server/discover");
      expect(out.status).toBe(401);
      expect(out.headers.get("www-authenticate")).toContain("resource_metadata=");
      expect((await legacy(who, "initialize", { protocolVersion: "2025-06-18", capabilities: {} })).status).toBe(401);
    }
    // On the legacy path it is still an unknown method, as before.
    const old = await legacy(t.clergy, "server/discover");
    expect(old.status).toBe(200);
    expect(errorOf(old)).toMatchObject({ code: -32601 });
    // Unknown methods are 404 on the 2026 path.
    for (const method of ["resources/list", "tools/delete_everything"]) {
      const out = await modern(t.clergy, method);
      expect(out.status).toBe(404);
      expect(errorOf(out)).toMatchObject({ code: -32601 });
    }
  });

  it("6. modern tools/list carries ttlMs and a private cacheScope; the legacy list is exactly what it was; every role gets the same tools in both eras", async () => {
    for (const who of [t.owner, t.clergy, t.carer]) {
      const old = await legacy(who, "tools/list");
      expect(JSON.parse(old.raw)).toEqual({ jsonrpc: "2.0", id: n, result: { tools: describeTools() } });
      const now = resultOf(await modern(who, "tools/list"));
      expect(now).toEqual({ resultType: "complete", tools: describeTools(), ttlMs: 3_600_000, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": { name: "crc-care", version: "1.0.0" } } });
      expect((now.tools as unknown[]).length).toBe(TOOLS.length);
    }
  });

  it("7. Origin: absent, our own or Claude's passes; anything else is 403 before the token is looked at", async () => {
    for (const origin of [undefined, "https://care.example.test", "https://claude.ai", "https://claude.com"]) {
      const h: Record<string, string> = origin ? { origin } : {};
      expect((await legacy(t.clergy, "tools/list", undefined, h)).status).toBe(200);
      expect((await modern(t.clergy, "tools/list", {}, h)).status).toBe(200);
    }
    for (const origin of ["https://evil.test", "https://claude.ai.evil.test", "null"]) {
      for (const who of [t.clergy, null] as const) {
        expect((await legacy(who, "tools/list", undefined, { origin })).status).toBe(403);
        expect((await modern(who, "tools/list", {}, { origin })).status).toBe(403);
      }
    }
  });

  it("8. GET and DELETE are 405; a batch is refused and none of it runs; a notification gets 202; no session id is ever minted", async () => {
    for (const handler of [mcpGet, mcpDelete]) {
      const res = await handler();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "care_log_contact", arguments: { contactId: CONTACT, kind: "call" }, _meta: meta() } });
    for (const headers of [{} as Record<string, string>, { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": "care_log_contact" }]) {
      const batch = await send(t.clergy, [call(1), call(2)], headers);
      expect(errorOf(batch)).toMatchObject({ code: -32600 });
      expect(batch.headers.get("mcp-session-id")).toBeNull();
    }
    expect(await db.select().from(contactLog)).toHaveLength(0);
    const note = await send(t.clergy, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(note.raw).toBe("");
    const modernNote = await send(t.clergy, { jsonrpc: "2.0", method: "notifications/cancelled", params: { _meta: meta() } }, { "mcp-protocol-version": MODERN, "mcp-method": "notifications/cancelled" });
    expect(modernNote.status).toBe(202);
    for (const r of [await legacy(t.clergy, "initialize", { protocolVersion: "2025-11-25", capabilities: {} }), await modern(t.clergy, "tools/list", {}, { "mcp-session-id": "abc" })]) {
      expect(r.headers.get("mcp-session-id")).toBeNull();
    }
  });

  it("9. the body cap: by declared length before the token, and by the stream once it passes", async () => {
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(70 * 1024), _meta: meta() } });
    const modernHeaders = { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" };
    for (const headers of [{} as Record<string, string>, modernHeaders]) {
      const declared = await mcp(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", "content-length": String(big.length), ...headers }, body: big }));
      expect(declared.status).toBe(413);
      const stream = new ReadableStream({
        start(c) {
          for (let i = 0; i < 8; i++) c.enqueue(new TextEncoder().encode(big.slice(i * 10_000, (i + 1) * 10_000)));
          c.close();
        },
      });
      const chunked = await mcp(new Request(URL_, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokenOf(t.clergy)}`, ...headers }, body: stream, duplex: "half" } as RequestInit));
      expect(chunked.status).toBe(413);
    }
  });

  it("10. the result guard covers structuredContent in both eras: a restricted item asked for by other clergy", async () => {
    const SUMMARY = "Admitted after a crisis; family does not know";
    await createCareItem(db, t.clergy, { sfContactId: CONTACT, sfAccountId: ACCOUNT, displayName: "Ruth Cohen", category: "mental_health", summary: SUMMARY, location: "Ward 5", restricted: true });
    const other = await addActor(db, "clergy3@example.test", "clergy");
    state.tokens.set(tokenOf(other), { email: other.email, name: other.name });
    const old = await legacy(other, "tools/call", { name: "care_get_person", arguments: { contactId: CONTACT } });
    const now = await modern(other, "tools/call", { name: "care_get_person", arguments: { contactId: CONTACT } });
    for (const r of [old, now]) {
      const result = resultOf(r);
      expect(result.isError).toBe(false);
      expect((result.structuredContent as Record<string, unknown>).restrictedCare).toHaveLength(1);
      expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual(result.structuredContent);
      expect(r.raw).not.toContain(SUMMARY);
      expect(r.raw).not.toContain("Ward 5");
    }
    expect(resultOf(now).structuredContent).toEqual(resultOf(old).structuredContent);
  });
});

describe("ping, and the branches at the edges of the 2026 checks", () => {
  it("ping on the 2026 path is answered with an empty complete result, after the same token and header checks", async () => {
    const r = await modern(t.clergy, "ping");
    expect(r.status).toBe(200);
    expect(resultOf(r)).toEqual({ resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "crc-care", version: "1.0.0" } } });
    expect((await modern(null, "ping")).status).toBe(401);
    expect(errorOf(await modern(t.clergy, "ping", {}, { "mcp-method": "tools/list" }))).toMatchObject({ code: -32020 });
    expect(errorOf(await modern(t.clergy, "ping", {}, {}, { "io.modelcontextprotocol/clientCapabilities": undefined }))).toMatchObject({ code: -32602 });
    // The legacy ping is unchanged.
    expect(resultOf(await legacy(t.clergy, "ping"))).toEqual({});
  });

  it("an Mcp-Name that is not valid UTF-8 once decoded is refused, and the tool does not run", async () => {
    const r = await modern(t.clergy, "tools/call", { name: "care_log_contact", arguments: { contactId: CONTACT, kind: "call" } }, { "mcp-name": `=?base64?${Buffer.from([0xff, 0xfe, 0x63]).toString("base64")}?=` });
    expect(r.status).toBe(400);
    expect(errorOf(r)).toMatchObject({ code: -32020 });
    expect(await db.select().from(contactLog)).toHaveLength(0);
  });

  it("a batch carrying 2026 headers is refused whole: nothing in it runs", async () => {
    const one = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "care_log_contact", arguments: { contactId: CONTACT, kind: "call" }, _meta: meta() } });
    const r = await send(t.clergy, [one(1), one(2)], { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": "care_log_contact" });
    expect(errorOf(r)).toMatchObject({ code: -32600 });
    expect(r.body?.result).toBeUndefined();
    expect(await db.select().from(contactLog)).toHaveLength(0);
  });

  it("a 2026 body with no jsonrpc member is 400, -32600", async () => {
    const r = await send(t.clergy, { id: 7, method: "tools/list", params: { _meta: meta() } }, { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" });
    expect(r.status).toBe(400);
    expect(errorOf(r)).toMatchObject({ code: -32600 });
  });

  it("_meta that is not an object is refused with -32602", async () => {
    for (const bad of ["2026-07-28", ["x"], 5]) {
      const r = await send(t.clergy, { jsonrpc: "2.0", id: 8, method: "tools/list", params: { _meta: bad } }, { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" });
      expect(r.status).toBe(400);
      expect(errorOf(r)).toMatchObject({ code: -32602 });
    }
  });
});

describe("the same gates on both eras", () => {
  it("no token, a token nobody issued, and a person since deactivated are refused alike", async () => {
    for (const who of [null, "garbage"] as const) {
      for (const r of [await legacy(who, "tools/list"), await modern(who, "tools/list"), await modern(who, "tools/call", { name: "care_today", arguments: {} })]) {
        expect(r.status).toBe(401);
        expect(r.headers.get("www-authenticate")).toMatch(/^Bearer /);
      }
    }
    await db.update(users).set({ active: false }).where(eq(users.id, t.clergy.id));
    for (const r of [await legacy(t.clergy, "tools/list"), await modern(t.clergy, "tools/list"), await modern(t.clergy, "server/discover")]) {
      expect(r.status).toBe(403);
      expect(r.headers.get("www-authenticate")).toBeNull();
    }
  });

  it("a role's refusals are the same in both eras", async () => {
    const legacyOut = resultOf(await legacy(t.carer, "tools/call", { name: "care_find_person", arguments: { query: "Cohen" } }));
    const modernOut = resultOf(await modern(t.carer, "tools/call", { name: "care_find_person", arguments: { query: "Cohen" } }));
    expect(legacyOut).toEqual({ content: [{ type: "text", text: "You do not have access to do that." }], isError: true });
    expect(modernOut).toMatchObject({ ...legacyOut, resultType: "complete" });
  });

  it("every response, of every kind, is no-store", async () => {
    const replies = [
      await legacy(t.clergy, "tools/list"),
      await modern(t.clergy, "tools/list"),
      await modern(t.clergy, "server/discover"),
      await modern(t.clergy, "tools/list", {}, { "mcp-method": "ping" }),
      await modern(t.clergy, "resources/list"),
      await legacy(null, "tools/list"),
      await legacy(t.clergy, "tools/list", undefined, { origin: "https://evil.test" }),
      await send(t.clergy, "{not json"),
      await send(t.clergy, { jsonrpc: "2.0", method: "notifications/initialized" }),
    ];
    for (const r of replies) expect(r.headers.get("cache-control")).toBe("no-store");
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 400, 404, 401, 403, 400, 202]);
  });
});
