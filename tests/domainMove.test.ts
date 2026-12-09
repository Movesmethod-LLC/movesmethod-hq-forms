import { expect, test } from "bun:test";
import { movedHost, servedOrigin } from "../src/domainMove";
import { gate, signInUrl, type HqEnv } from "../src/hq";

const NEW = "https://forms.movesmethodhq.com", OLD = "https://forms.movesmethodtest.com";
const req = (url: string, headers: Record<string, string> = {}, method = "GET") => new Request(url, { method, headers });
const page = { "sec-fetch-dest": "document", accept: "text/html" };

test("a page load on the old host moves to the same path and query on the new host", () => {
  const r = movedHost(req(`${OLD}/forms/job-application-x1?utm_source=a&name=b`, page), NEW);
  expect(r?.status).toBe(302);
  expect(r?.headers.get("location")).toBe(`${NEW}/forms/job-application-x1?utm_source=a&name=b`);
  expect(movedHost(req(`${OLD}/home`, page, "HEAD"), NEW)?.headers.get("location")).toBe(`${NEW}/home`);
  // No Sec-Fetch headers (old browsers, curl): Accept decides.
  expect(movedHost(req(`${OLD}/forms/x`, { accept: "text/html,*/*" }), NEW)?.status).toBe(302);
});

test("never moved: embeds, fetches, other methods, the API and uploads, the callback, files, the new host", () => {
  expect(movedHost(req(`${OLD}/forms/x`, { "sec-fetch-dest": "iframe", accept: "text/html" }), NEW)).toBeNull();
  expect(movedHost(req(`${OLD}/forms/x`, { "sec-fetch-dest": "empty", accept: "text/html" }), NEW)).toBeNull();
  expect(movedHost(req(`${OLD}/forms/x`, { accept: "application/json" }), NEW)).toBeNull();
  expect(movedHost(req(`${OLD}/forms/x`, page, "POST"), NEW)).toBeNull();
  for (const p of ["/api/forms/x", "/api/forms/x/answer", "/open/forms/1", "/local/temp/abc", "/auth/hq/callback?ticket=t", "/_moves/embed.js",
    "/_nuxt/entry.js", "/__nuxt_island/x", "/forms/x/_payload.json", "/widgets/iframe.min.js", "/img/moves-forms.svg", "/mcp", "/.well-known/x"])
    expect(movedHost(req(`${OLD}${p}`, page), NEW)).toBeNull();
  expect(movedHost(req(`${NEW}/forms/x`, page), NEW)).toBeNull();
  // Before WEB_ORIGIN moves (or in tests), the old host is the app's own: nothing moves.
  expect(movedHost(req(`${OLD}/forms/x`, page), OLD)).toBeNull();
});

test("both hosts are served; any other origin isn't", () => {
  expect(servedOrigin(NEW, NEW)).toBe(true);
  expect(servedOrigin(OLD, NEW)).toBe(true);
  expect(servedOrigin("https://movesmethod-forms.example.workers.dev", NEW)).toBe(false);
});

test("the sign-in comes back to the host the person is on, so HQ's ticket matches either", async () => {
  const env: HqEnv = { WEB_ORIGIN: NEW, HQ_URL: "https://movesmethodhq.com", HQ_SESSION_SECRET: "s" };
  for (const origin of [NEW, OLD]) {
    const u = new URL(signInUrl(env, "/home", origin));
    expect(u.origin + u.pathname).toBe("https://movesmethodhq.com/api/auth/sso");
    expect(new URL(u.searchParams.get("return")!).origin).toBe(origin);
    const r = new Request(`${origin}/home`, { headers: { accept: "text/html" } });
    const g = await gate(r, env, new URL(r.url), async () => new Response("no", { status: 500 }));
    expect("res" in g && new URL(new URL(g.res.headers.get("location")!).searchParams.get("return")!).origin).toBe(origin);
  }
  let redeemedFor = "";
  const withRpc: HqEnv = { ...env, HQ_RPC: { redeemForms: async (_t, o) => { redeemedFor = o; return { error: "bad_ticket" }; }, checkForms: async () => ({ allowed: true }) } };
  const cb = new Request(`${OLD}/auth/hq/callback?ticket=x&next=/home`);
  await gate(cb, withRpc, new URL(cb.url), async () => new Response("no", { status: 500 }));
  expect(redeemedFor).toBe(OLD);
});
