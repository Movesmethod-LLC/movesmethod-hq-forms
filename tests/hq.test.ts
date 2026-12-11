import { expect, test } from "bun:test";
import { gate, hqSigned, isPublicPage, safeNext, signInUrl, type HqEnv } from "../src/hq";

const ORIGIN = "https://forms.movesmethodtest.com";
const env = (over: Partial<HqEnv> = {}): HqEnv => ({ WEB_ORIGIN: ORIGIN, HQ_URL: "https://hq.movesmethodtest.com", HQ_SESSION_SECRET: "s", PASSWORD_SIGNIN: "agent@x.co", ...over });
const noMint = async () => new Response("no", { status: 500 });
/** An OpnForm-like JWT for user `sub` (the Worker reads `sub` only; OpnForm checks the signature). */
const jwt = (sub: number) => `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify({ sub, exp: 9e9 })).replace(/=+$/, "")}.sig`;
const run = (path: string, init: RequestInit = {}, e = env(), mint = noMint) => {
  const req = new Request(ORIGIN + path, init);
  return gate(req, e, new URL(req.url), mint);
};

test("signs like the app (PHP hash_hmac in patches/0002 HqSessionController)", async () => {
  expect(await hqSigned("s", { email: "a@b.co", name: "A B", admin: true, at: 1 })).toBe("20061001e711f26106f7dec0ecf98d0d1fa02334ed71cb138f82f2b8faf5230e");
});

test("forms and Nuxt's files are public, the team's pages aren't", () => {
  for (const p of ["/forms/job-application-x1", "/forms/abc/", "/forms/abc/_payload.json", "/_nuxt/entry.js", "/_i18n/421df6e6/en/messages.json", "/img/moves-forms.svg", "/favicon.ico", "/widgets/embed-min.js", "/widgets/opnform-sdk.min.js"]) expect(isPublicPage(p)).toBe(true);
  for (const p of ["/", "/home", "/forms/create", "/forms/create/guest", "/forms/abc/edit", "/forms/abc/show/submissions", "/settings/workspace"]) expect(isPublicPage(p)).toBe(false);
});

test("comes back only to a path on this app", () => {
  expect(safeNext("/forms/x/show?y=1")).toBe("/forms/x/show?y=1");
  for (const bad of ["https://evil.com", "//evil.com", "/\\evil.com", "/login", "/auth/hq/callback?ticket=x", 5, ""]) expect(safeNext(bad)).toBe("/home");
  const u = new URL(signInUrl(env(), "/home"));
  expect(u.origin + u.pathname).toBe("https://hq.movesmethodtest.com/api/auth/sso");
  expect(u.searchParams.get("app")).toBe("forms");
  expect(u.searchParams.get("return")).toBe(`${ORIGIN}/auth/hq/callback?next=%2Fhome`);
});

test("respondents go through: a form, its API calls and uploads", async () => {
  for (const p of ["/forms/x", "/api/forms/x", "/api/forms/x/answer", "/api/upload-file", "/api/vapor/signed-storage-url"])
    expect("pass" in (await run(p, { headers: { accept: "text/html" } }))).toBe(true);
});

test("team pages send you to HQ; team API calls without the pass are refused", async () => {
  const page = await run("/home", { headers: { accept: "text/html" } });
  expect("res" in page && page.res.status).toBe(302);
  expect("res" in page && page.res.headers.get("location")).toStartWith("https://hq.movesmethodtest.com/api/auth/sso?app=forms");
  const api = await run("/api/open/forms", { headers: { authorization: "Bearer abc" } });
  expect("res" in api && api.res.status).toBe(401);
});

test("OpnForm's own sign-up and other sign-ins are off; password sign-in only for the listed account", async () => {
  for (const p of ["/api/register", "/api/password/email", "/api/oauth/connect/google", "/api/moves/hq-session", "/api/auth/x/redirect"]) {
    const g = await run(p, { method: "POST" });
    expect("res" in g && g.res.status).toBe(403);
  }
  const login = (email: string) => run("/api/login", { method: "POST", body: JSON.stringify({ email }), headers: { "content-type": "application/json" } });
  expect("res" in (await login("someone@movesmethod.com"))).toBe(true);
  const ok = await login("Agent@x.co");
  if (!("pass" in ok) || !ok.passFor) throw new Error("no password pass");
  expect(ok.setCookie).toBeUndefined();
  // The pass waits for OpnForm's answer: none for a wrong password, 12 hours for the token it gave.
  expect(await ok.passFor(Response.json({ message: "These credentials do not match our records." }, { status: 422 }))).toBeUndefined();
  const pass = (await ok.passFor(Response.json({ token: jwt(7), expires_in: 86400 })))!;
  expect(pass).toContain("__Host-forms_hq=");
  const maxAge = Number(pass.match(/Max-Age=(\d+)/)![1]);
  expect(maxAge).toBeGreaterThan(11 * 3600);
  expect(maxAge).toBeLessThanOrEqual(12 * 3600);
  // Only with that token: another user's Bearer is refused.
  const cookie = pass.split(";")[0]!;
  expect("pass" in (await run("/api/open/forms", { headers: { authorization: `Bearer ${jwt(7)}`, cookie } }))).toBe(true);
  const other = await run("/api/open/forms", { headers: { authorization: `Bearer ${jwt(8)}`, cookie } });
  expect("res" in other && other.res.status).toBe(401);
  const lp = await run("/login", { headers: { accept: "text/html" } });
  expect("res" in lp && lp.res.status).toBe(302);
});

test("the callback sets OpnForm's token and the pass; a pass lets team calls through; HQ saying no signs out", async () => {
  let allowed = true;
  const e = env({ HQ_RPC: {
    redeemForms: async t => t === "good" ? { email: "Brahim@X.co", name: "Brahim", admin: true, sid: "s1", bind } : { error: "bad_ticket" },
    checkForms: async (_e, sid) => { asked.push(sid); return { allowed, session }; },
  } });
  const asked: unknown[] = [];
  let session: "live" | "ended" = "live";
  const { nonce, bind } = await start();
  let sent: any;
  const mint = async (body: string, sig: string) => { sent = { body: JSON.parse(body), sig }; return Response.json({ token: jwt(3), expires_in: 3600 }); };
  const g = await run("/auth/hq/callback?ticket=good&next=%2Fforms%2Fx%2Fedit", { headers: { cookie: nonce } }, e, mint);
  if (!("res" in g)) throw new Error("no response");
  expect(g.res.status).toBe(302);
  expect(g.res.headers.get("location")).toBe("/forms/x/edit");
  expect(sent.body.email).toBe("brahim@x.co");
  expect(sent.sig).toBe(await hqSigned("s", sent.body));
  const cookies = g.res.headers.getSetCookie();
  expect(cookies.some(c => c.startsWith(`opnform_token=${jwt(3)};`) && !/HttpOnly/i.test(c))).toBe(true);
  expect(cookies).toContain("__Host-forms_sso=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
  const pass = cookies.find(c => c.startsWith("__Host-forms_hq="))!.split(";")[0];

  const team = await run("/api/open/forms", { headers: { authorization: `Bearer ${jwt(3)}`, cookie: pass } }, e);
  expect("pass" in team && team.team).toBe(true);
  const stranger = await run("/api/open/forms", { headers: { authorization: `Bearer ${jwt(4)}`, cookie: pass } }, e);
  expect("res" in stranger && stranger.res.status).toBe(401);

  // A minute later HQ is asked again
  const realNow = Date.now;
  Date.now = () => realNow() + 2 * 60e3;
  try {
    const live = await run("/api/open/forms", { headers: { authorization: `Bearer ${jwt(3)}`, cookie: pass } }, e);
    expect("pass" in live && live.setCookie).toContain("__Host-forms_hq=");
    expect(asked).toEqual(["s1"]);
    // Signed out of HQ: this browser is signed out and sent back through HQ
    session = "ended";
    const ended = await run("/forms/x/edit", { headers: { accept: "text/html", cookie: pass } }, e);
    expect("res" in ended && ended.res.status).toBe(302);
    expect("res" in ended && new URL(ended.res.headers.get("location")!).searchParams.get("bind")).toMatch(/^[0-9a-f]{64}$/);
    expect("res" in ended && ended.res.headers.getSetCookie()).toContain("__Host-forms_hq=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
    session = "live";
    allowed = false;
    const no = await run("/api/open/forms", { headers: { authorization: `Bearer ${jwt(3)}`, cookie: pass } }, e);
    expect("res" in no && no.res.status).toBe(401);
    expect("res" in no && no.res.headers.getSetCookie().some(c => c.startsWith("opnform_token=;"))).toBe(true);
  } finally {
    Date.now = realNow;
  }

  const bad = await run("/auth/hq/callback?ticket=nope", {}, e, mint);
  expect("res" in bad && bad.res.status).toBe(400);
});

const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, "0")).join("");
/** /login → the nonce cookie and the bind HQ gets. */
async function start() {
  const g = await run("/login", { headers: { accept: "text/html" } });
  if (!("res" in g)) throw new Error("no redirect");
  const set = g.res.headers.getSetCookie().find(c => c.startsWith("__Host-forms_sso="))!;
  return { res: g.res, set, nonce: set.split(";")[0]!, bind: new URL(g.res.headers.get("location")!).searchParams.get("bind")! };
}

test("sign-in starts with a nonce cookie and bind=sha256(nonce)", async () => {
  const { res, set, nonce, bind } = await start();
  expect(res.status).toBe(302);
  expect(new URL(res.headers.get("location")!).searchParams.get("app")).toBe("forms");
  expect(nonce).toMatch(/^__Host-forms_sso=[0-9a-f]{64}$/);
  expect(set).toContain("HttpOnly; Secure; SameSite=Lax; Max-Age=600");
  expect(bind).toBe(await sha(nonce.split("=")[1]!));
  const page = await run("/home", { headers: { accept: "text/html" } });
  expect("res" in page && new URL(page.res.headers.get("location")!).searchParams.get("bind")).toMatch(/^[0-9a-f]{64}$/);
});

test("the callback refuses a ticket this browser didn't ask for, or one with no bind", async () => {
  const { nonce, bind } = await start();
  let minted = 0;
  const mint = async () => { minted++; return Response.json({ token: jwt(3), expires_in: 3600 }); };
  for (const [rpcBind, cookie] of [[bind, ""], [null, nonce], ["0".repeat(64), nonce], [bind, `${nonce}; ${nonce}`]] as const) {
    const e = env({ HQ_RPC: { redeemForms: async () => ({ email: "a@x.co", name: "A", admin: false, sid: "s1", bind: rpcBind }), checkForms: async () => ({ allowed: true }) } });
    const g = await run("/auth/hq/callback?ticket=t&next=%2Fforms%2Fx%2Fedit", cookie ? { headers: { cookie } } : {}, e, mint);
    expect("res" in g && g.res.status).toBe(400);
    expect("res" in g && (await g.res.text())).toContain('href="/forms/x/edit"');
  }
  expect(minted).toBe(0);
});
