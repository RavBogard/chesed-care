/**
 * How long a 2026-07-28 client may keep a list before asking again (`ttlMs`), and who may share the copy
 * (`cacheScope`). The tool list only changes with a deploy, so an hour is enough. It is marked private:
 * today every signed-in person gets the same list, but a list is answered per token, and a private copy
 * stays correct if it is ever filtered by role. server/discover says the same thing to everyone (the
 * versions, the capabilities and the instructions, all of them public in this repository), so it is public.
 * There are no list-changed notices: a client learns of a new tool when its copy goes stale.
 */
export const TOOLS_LIST_CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: "private" } as const;
export const DISCOVER_CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: "public" } as const;
