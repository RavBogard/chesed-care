import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Actor } from "@/server/access/policy";
import { createCareItem } from "@/server/care/care-items";
import { createContactEntry } from "@/server/care/contact-log";
import { createFollowUp } from "@/server/care/follow-ups";
import type { Db } from "@/server/db/types";
import type { SalesforceClient, SfRow } from "@/server/salesforce/client";
import { ACCOUNT, addActor, CONTACT, team, testDb } from "./support/db";

// The last line before a result leaves (src/server/mcp/guard.ts) and the time limit on a call. The access
// rules are real; only the token lookup and Salesforce are replaced, and the route is the real /api/mcp.
// Credential-shaped strings are put together at run time, so no line of this file looks like one to the public-copy check.
const DB_URL = vi.hoisted(() => (login: string) => ["postgresql", "://", login, "@db.example.test/care"].join(""));
const state = vi.hoisted(() => ({ db: null as unknown, tokens: new Map<string, { email: string; name: string | null }>(), tokenFails: false }));
vi.mock("@/server/db/client", () => ({ getDb: () => state.db }));
vi.mock("@/server/mcp/token", () => ({
  resolveConnectorToken: async (token: string) => {
    if (state.tokenFails) throw Object.assign(new Error(`connect ECONNREFUSED at ${DB_URL("user:hunter2")}`), { name: "DatabaseError" });
    return state.tokens.get(token) ?? null;
  },
}));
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

import { maxDuration, POST as mcp } from "@/app/api/mcp/route";
import { MAX_RESULT_CHARS, TOOL_DEADLINE_MS } from "@/server/mcp/guard";
import { TOOLS, type Tool, type ToolDeps } from "@/server/mcp/tools";
import { callTool, onlyReads } from "@/server/mcp/transport";

let db: Db;
let t: Awaited<ReturnType<typeof team>>;
let id = 0;
const tokenOf = (a: Actor) => `token-for-${a.email.replace(/[^a-z0-9]/g, "-")}`;

/** The raw response, so every byte that leaves can be searched, and the parsed result. */
async function call(actor: Actor, name: string, args: Record<string, unknown> = {}) {
  const res = await mcp(
    new Request("https://care.example.test/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokenOf(actor)}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  expect(res.status).toBe(200);
  const raw = await res.text();
  const result = (JSON.parse(raw) as { result: { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError: boolean } }).result;
  return { raw, result, text: result.content[0].text, structured: result.structuredContent };
}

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
  state.tokenFails = false;
  t = await team(db);
  state.tokens.clear();
  for (const a of Object.values(t)) state.tokens.set(tokenOf(a), { email: a.email, name: a.name });
});

describe("what a viewer may not see never leaves, in the text or in the structured result", () => {
  const SUMMARY = "Admitted after a crisis; family does not know";
  const NOTE = "She asked that no one be told";
  const HIDDEN = "Private words about the diagnosis";

  it("a restricted care item asked for by clergy who are neither its owner nor named on it", async () => {
    const item = await createCareItem(db, t.clergy, { sfContactId: CONTACT, sfAccountId: ACCOUNT, displayName: "Ruth Cohen", category: "mental_health", summary: SUMMARY, location: "Ward 5", restricted: true, restrictedShowsCarer: true });
    await createFollowUp(db, t.clergy, { careItemId: item.id, title: "Call the ward", dueDate: "2026-11-20" });
    await createContactEntry(db, t.clergy, { careItemId: item.id, kind: "visit", occurredAt: "2026-11-20T15:00:00Z", note: NOTE });
    const other = await addActor(db, "clergy3@example.test", "clergy");
    state.tokens.set(tokenOf(other), { email: other.email, name: other.name });

    const page = await call(other, "care_get_person", { contactId: CONTACT });
    expect(page.result.isError).toBe(false);
    expect(JSON.parse(page.text)).toEqual(page.structured);
    expect(page.structured!.restrictedCare).toEqual([{ careItemId: item.id, person: "Ruth Cohen", contactId: CONTACT, outsidePersonId: null, restricted: true, inCareOf: "clergy" }]);
    for (const name of ["care_today", "care_brief_person"] as const) {
      const out = await call(other, name, name === "care_brief_person" ? { contactId: CONTACT } : {});
      expect(out.result.isError).toBe(false);
      for (const secret of [SUMMARY, NOTE, "Ward 5", "Call the ward", "mental_health"]) expect(out.raw).not.toContain(secret);
    }
    // Asking for it by Id: refused, and the refusal says nothing of it either.
    for (const [name, args] of [
      ["care_list_journeys", { careItemId: item.id }],
      ["care_update_care_item", { careItemId: item.id, summary: "x" }],
      ["care_close_care_item", { careItemId: item.id }],
    ] as const) {
      const out = await call(other, name, args);
      expect(out.result.isError).toBe(true);
      expect(out.structured).toBeUndefined();
      for (const secret of [SUMMARY, NOTE, "Ward 5", "mental_health"]) expect(out.raw).not.toContain(secret);
    }
    for (const secret of [SUMMARY, NOTE, "Ward 5", "Call the ward", "mental_health"]) expect(page.raw).not.toContain(secret);
  });

  it("another person's private note: listed as hidden, its words nowhere", async () => {
    await createContactEntry(db, t.clergy2, { sfContactId: CONTACT, displayName: "Ruth Cohen", kind: "call", occurredAt: "2026-11-21T15:00:00Z", note: HIDDEN, private: true });
    const page = await call(t.clergy, "care_get_person", { contactId: CONTACT });
    expect(page.structured!.contactLog).toEqual([expect.objectContaining({ note: null, noteHidden: true })]);
    expect((JSON.parse(page.text) as { contactLog: unknown[] }).contactLog).toEqual([expect.objectContaining({ note: null, noteHidden: true })]);
    const brief = await call(t.clergy, "care_brief_person", { contactId: CONTACT });
    expect(brief.result.isError).toBe(false);
    for (const out of [page, brief]) expect(out.raw).not.toContain("diagnosis");
  });
});

describe("the guard on every result", () => {
  const deps = () => ({ db, sf: () => ({}) as SalesforceClient, now: new Date(), actor: t.clergy }) as ToolDeps;
  const fake = (run: () => Promise<unknown>, readOnly = true): Tool => ({
    name: "care_fake",
    title: "Fake",
    description: "A stand-in.",
    input: z.strictObject({}),
    annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false },
    run: run as Tool["run"],
  });
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errors.mockRestore();
  });
  const logged = () => JSON.stringify(errors.mock.calls);

  it("an exception inside a tool: a calm refusal, never the error's text or stack, in the result or the log", async () => {
    const leak = "duplicate key value violates unique constraint; Key (note)=(Words from a visit)";
    for (const run of [
      async () => {
        throw new Error(leak);
      },
      () => {
        throw Object.assign(new Error(leak), { name: "DatabaseError" });
      },
    ]) {
      const out = await callTool(fake(run as () => Promise<unknown>), {}, deps());
      expect(out).toEqual({ content: [{ type: "text", text: "Something went wrong. Please try again." }], isError: true });
    }
    expect(logged()).not.toContain("Words from a visit");
    expect(logged()).not.toContain("duplicate key");
  });

  const WITHHELD = { content: [{ type: "text", text: "This record could not be shown here. Open it in the app." }], isError: true };

  it("a result carrying one of the server's own secrets, a private key, or not a plain object, is withheld whole, and says so for good", async () => {
    const before = process.env.DATABASE_URL;
    process.env.DATABASE_URL = DB_URL("care-app:not-a-real-password");
    try {
      for (const value of [{ oops: process.env.DATABASE_URL }, { nested: [{ deep: `see ${process.env.DATABASE_URL} here` }] }, { key: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\nabc" }, ["not", "an", "object"], null]) {
        const out = await callTool(fake(async () => value), {}, deps());
        expect(out).toEqual(WITHHELD);
      }
      expect(logged()).not.toContain("not-a-real-password");
      // The log names the tool and why, nothing of the result.
      expect(errors.mock.calls.every((c: unknown[]) => c.length === 3 && c[1] === "care_fake")).toBe(true);
    } finally {
      if (before === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = before;
    }
  });

  it("a password in a URL is removed in place and the record delivered; ordinary text across lines is left alone", async () => {
    const twoLines = "Zoom: https://zoom.us\nemail:someone@example.test";
    const other = 'a "quoted": https://x.test:443/p and b:c@d.test';
    const plain = await callTool(fake(async () => ({ note: twoLines, other })), {}, deps());
    expect(plain.isError).toBe(false);
    expect(plain.structuredContent).toEqual({ note: twoLines, other });
    expect(JSON.parse(plain.content[0].text)).toEqual(plain.structuredContent);

    const withPassword = await callTool(fake(async () => ({ note: "Join at https://visit:open-sesame@meet.example.test/room then call", rows: [{ link: "ftp://a:b@files.example.test" }] })), {}, deps());
    expect(withPassword.isError).toBe(false);
    expect(withPassword.structuredContent).toEqual({ note: "Join at https://visit:[removed]@meet.example.test/room then call", rows: [{ link: "ftp://a:[removed]@files.example.test" }] });
    expect(JSON.parse(withPassword.content[0].text)).toEqual(withPassword.structuredContent);
    expect(withPassword.content[0].text).not.toContain("open-sesame");
  });

  it("through the real route: a note written across two lines is read back whole by care_get_person", async () => {
    const twoLines = "Zoom: https://zoom.us\nemail:someone@example.test";
    await createContactEntry(db, t.clergy, { sfContactId: CONTACT, displayName: "Ruth Cohen", kind: "call", occurredAt: "2026-11-21T15:00:00Z", note: twoLines });
    const page = await call(t.clergy, "care_get_person", { contactId: CONTACT });
    expect(page.result.isError).toBe(false);
    expect(page.structured!.contactLog).toEqual([expect.objectContaining({ note: twoLines })]);
  });

  it("an ordinary result goes out as the same JSON twice, plain data only, under the size cap", async () => {
    const out = await callTool(fake(async () => ({ when: new Date("2026-11-23T16:00:00Z"), name: "Ruth Cohen", email: "ruth@example.test", gone: undefined })), {}, deps());
    expect(out.isError).toBe(false);
    expect(out.structuredContent).toEqual({ when: "2026-11-23T16:00:00.000Z", name: "Ruth Cohen", email: "ruth@example.test" });
    expect(JSON.parse(out.content[0].text)).toEqual(out.structuredContent);
    const big = await callTool(fake(async () => ({ rows: "x".repeat(MAX_RESULT_CHARS) })), {}, deps());
    expect(big).toEqual({ content: [{ type: "text", text: "The result is too large; narrow the request." }], isError: true });
  });

  describe("a slow tool", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });

    it("a slow read answers the retryable message at the deadline; a slow write is not answered early and its result is delivered when it finishes", async () => {
      let fail: (e: Error) => void = () => {};
      const hanging = () => new Promise<never>((_, reject) => (fail = reject));
      const read = callTool(fake(hanging), {}, deps());
      await vi.advanceTimersByTimeAsync(TOOL_DEADLINE_MS - 1);
      let settled = false;
      void read.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await read).toEqual({ content: [{ type: "text", text: "This took too long and was stopped. Please try again in a moment." }], isError: true });
      // The abandoned read failing later is swallowed, not an unhandled rejection.
      fail(new Error("late"));
      expect(logged()).toContain("timed out");

      let finish: (v: Record<string, unknown>) => void = () => {};
      const write = callTool(fake(() => new Promise((resolve) => (finish = resolve)), false), {}, deps());
      let written = false;
      void write.then(() => (written = true));
      await vi.advanceTimersByTimeAsync(TOOL_DEADLINE_MS * 4);
      expect(written).toBe(false);
      finish({ logged: true, contactLogId: "c1" });
      expect(await write).toEqual({ content: [{ type: "text", text: '{"logged":true,"contactLogId":"c1"}' }], structuredContent: { logged: true, contactLogId: "c1" }, isError: false });
    });

    it("the read deadline is shorter than the route's own limit, which is stated as the platform default", () => {
      expect(maxDuration).toBe(300);
      expect(TOOL_DEADLINE_MS).toBeLessThan(maxDuration * 1000 - 5000);
    });
  });

  it("every tool is told apart as a read or a write by its annotations: exactly the eleven reads, nineteen writes", () => {
    expect(TOOLS.every((tool) => typeof tool.annotations.readOnlyHint === "boolean")).toBe(true);
    expect(TOOLS.filter(onlyReads).map((tool) => tool.name).sort()).toEqual(
      ["care_brief_person", "care_find_person", "care_get_person", "care_inbox", "care_list_journeys", "care_team_overview", "care_today", "care_upcoming_dates", "meals_coverage", "misheberach_list", "volunteers_open_tasks"].sort(),
    );
    expect(TOOLS.filter((tool) => !onlyReads(tool))).toHaveLength(19);
  });

  it("a failure before any tool runs (the token store) is a bare 500: no message, no stack", async () => {
    state.tokenFails = true;
    const res = await mcp(new Request("https://care.example.test/api/mcp", { method: "POST", headers: { authorization: `Bearer ${tokenOf(t.clergy)}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }));
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const raw = await res.text();
    expect(JSON.parse(raw)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    expect(raw + logged()).not.toContain("hunter2");
    expect(raw + logged()).not.toContain("ECONNREFUSED");
  });
});
