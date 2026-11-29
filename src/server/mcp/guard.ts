/**
 * The last line before a tool result leaves: a time limit on the call, and a check
 * on what it returns. Access is decided long before this (src/server/access/policy.ts,
 * through the server functions every tool calls), and the tools build their results
 * from what those functions already filtered (./shapes.ts). This only makes sure that
 * what goes out is plain data, sent once as text and once as the same structured
 * value, under the size cap, with any password in a URL removed, and never carrying
 * one of this server's own secrets or a private key (that result is withheld whole).
 */

/**
 * The longest a READ tool may run before the call answers "try again" (src/server/mcp/transport.ts). A
 * writing tool has no such limit: it is never answered early or left running behind an answer, and runs
 * to the end under the route's own limit (maxDuration in src/app/api/mcp/route.ts).
 */
export const TOOL_DEADLINE_MS = 45_000;
export const MAX_RESULT_CHARS = 200_000;

export const TIMED_OUT = Symbol("timed out");

/** The work's value, or TIMED_OUT once `ms` has passed. A late failure of abandoned work is swallowed, never thrown later. */
export async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    work.catch(() => {});
  }
}

// Environment variables whose values are credentials. Names only; a value is read just to be looked for.
const SECRET_NAME = /SECRET|PASSWORD|PRIVATE|TOKEN|API_KEY|_KEY$|DATABASE.*URL|ACCESS_CODE/;
const MIN_SECRET_LENGTH = 12;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
// A password in a URL's authority, scheme://user:password@host: the user and password hold no whitespace, "/", "?", "#" or "@".
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/?#:@]+:)[^\s/?#@]+@/gi;
export const REMOVED = "[removed]";

function secretValues(): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || value.length < MIN_SECRET_LENGTH || name.includes("PUBLIC") || !SECRET_NAME.test(name)) continue;
    out.push(value);
  }
  return out;
}

/** Whether one string carries what must never leave: a configured secret's value, or a private key. */
export function carriesSecret(value: string, secrets: readonly string[] = secretValues()): boolean {
  return PRIVATE_KEY.test(value) || secrets.some((secret) => value.includes(secret));
}

/** A string with the password of any URL in it replaced by [removed]; the rest of the string as it was. */
export function redactUrlPasswords(value: string): string {
  return value.replace(URL_PASSWORD, `$1${REMOVED}@`);
}

/**
 * Every string value of plain JSON data, checked one by one (never the serialised text, where an escaped
 * line break or a quote could join two unrelated pieces): a URL password is removed in place, and a secret
 * makes the whole result withheld (null).
 */
function cleanStrings(value: unknown, secrets: readonly string[]): { value: unknown } | null {
  if (typeof value === "string") return carriesSecret(value, secrets) ? null : { value: redactUrlPasswords(value) };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = cleanStrings(item, secrets);
      if (!cleaned) return null;
      out.push(cleaned.value);
    }
    return { value: out };
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (carriesSecret(key, secrets)) return null;
      const cleaned = cleanStrings(item, secrets);
      if (!cleaned) return null;
      out[key] = cleaned.value;
    }
    return { value: out };
  }
  return { value };
}

export type Sealed = { ok: true; text: string; structured: Record<string, unknown> } | { ok: false; reason: "shape" | "size" | "credential" };

/**
 * A tool's return value as it may be sent: a plain object, reduced to JSON data (no dates as objects, no
 * functions, no prototypes), its strings checked, then serialised once. The structured value is parsed back
 * from that same text, so the two can never differ.
 */
export function sealResult(out: unknown): Sealed {
  if (!out || typeof out !== "object" || Array.isArray(out)) return { ok: false, reason: "shape" };
  const first = JSON.stringify(out);
  if (typeof first !== "string") return { ok: false, reason: "shape" };
  if (first.length > MAX_RESULT_CHARS) return { ok: false, reason: "size" };
  const cleaned = cleanStrings(JSON.parse(first), secretValues());
  if (!cleaned) return { ok: false, reason: "credential" };
  const text = JSON.stringify(cleaned.value);
  if (text.length > MAX_RESULT_CHARS) return { ok: false, reason: "size" };
  return { ok: true, text, structured: JSON.parse(text) as Record<string, unknown> };
}
