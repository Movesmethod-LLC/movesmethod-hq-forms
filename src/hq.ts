/* Sign-in through Moves HQ (HQ's server/formsRpc.ts and docs/forms.md there). HQ is the one sign-in and decides who opens
   Forms (its `forms` tool, Settings › Access › Tools); OpnForm keeps its own users, made on first sign-in in the one shared
   workspace (patches/0002, api/app/Http/Controllers/Moves/HqSessionController.php).

   1. A team page with no HQ pass: off to HQ's /api/auth/sso?app=forms&return=<this app>/auth/hq/callback?next=<path>&bind=<hash>,
      with a nonce cookie whose hash is `bind` (src/ssoBind.ts). Inside HQ's frame the person is already signed in there,
      so it comes straight back with a one-time ticket.
   2. /auth/hq/callback swaps the ticket over the HQ_RPC binding (FormsRpc.redeemForms) for the email, the HQ session it
      came from (`sid`) and `bind`; it goes on only when this browser holds the nonce behind `bind` (login CSRF). It asks the
      app from inside for a session (POST /api/moves/hq-session, HMAC with HQ_SESSION_SECRET), sets OpnForm's own token
      cookie (opnform_token, which its app reads) and the HQ pass: a signed cookie naming the email, OpnForm's user id in
      that token, the HQ session and when HQ last said yes.
   3. A team call (one carrying OpnForm's token) needs the pass, and the token must be the pass's user's; a pass over a
      minute old asks HQ again (FormsRpc.checkForms with the HQ session), so someone removed in HQ, or a browser whose HQ
      session ended (signed out of HQ), is signed out.
   Password sign-in is only for PASSWORD_SIGNIN (the agent's test account): its pass is set only when OpnForm accepted the
   password, for the token it gave, and lasts 12 hours. Sign-up, password resets and OpnForm's other sign-ins are off.
   Forms themselves (/forms/<slug>), submitting them and their uploads stay public. */

import { HQ_ORIGINS } from "./domainMove";
import { clearNonce, bound, startSignIn } from "./ssoBind";
import { type Theme, themeHead } from "./theme";

export interface HqRpc {
  redeemForms(ticket: string, origin: string): Promise<{ email: string; name: string; admin: boolean; sid?: string | null; bind?: string | null } | { error: string }>;
  /** With `sid`, HQ also says whether that HQ session is still on (`session`; an older HQ leaves it out: on). */
  checkForms(email: string, sid?: string): Promise<{ allowed: boolean; session?: "live" | "ended" }>;
}

export interface HqEnv {
  WEB_ORIGIN: string;
  HQ_URL: string;
  HQ_RPC?: HqRpc;
  HQ_SESSION_SECRET: string;
  /** Comma-separated emails that may still sign in with a password (the agent's test account). */
  PASSWORD_SIGNIN?: string;
}

const PASS = "__Host-forms_hq";
const TOKEN = "opnform_token";
const PASS_DAYS = 7;
/** The test account's password pass: hours, not days (HQ never re-checks it). */
const PW_PASS_HOURS = 12;
const CHECK_MS = 60e3;

/** `uid`: OpnForm's user id in the token the pass goes with (its JWT `sub`); `sid`: the HQ session (none on a password pass). */
type Pass = { email: string; chk: number; exp: number; pw?: true; uid?: string; sid?: string };

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const b64url = (s: string) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));
export async function hmacHex(secret: string, text: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
const sameText = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

/** The app's /api/moves/hq-session signature (HqSessionController): same fields, same order. */
export const hqSigned = (secret: string, b: { email: string; name: string; admin: boolean; at: number }) =>
  hmacHex(secret, `hq-session\n${b.email}\n${b.name}\n${b.admin ? 1 : 0}\n${b.at}`);

const passKey = (env: HqEnv) => `forms-hq-pass:${env.HQ_SESSION_SECRET}`;
async function passCookie(env: HqEnv, p: Pass) {
  const body = b64url(JSON.stringify(p));
  return `${PASS}=${body}.${await hmacHex(passKey(env), body)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor((p.exp - Date.now()) / 1000))}`;
}
/** OpnForm's user id in its JWT (`sub`). Not verified here: OpnForm checks the signature; this only ties the token to the pass. */
export function tokenUser(token: string | undefined): string | null {
  try {
    const sub = (JSON.parse(fromB64url(token?.split(".")[1] ?? "")) as { sub?: unknown }).sub;
    return typeof sub === "string" || typeof sub === "number" ? String(sub) : null;
  } catch {
    return null;
  }
}
/** OpnForm's own token cookie: its app reads it (stores/auth.js), so not HttpOnly. */
const tokenCookie = (token: string, maxAge: number) => `${TOKEN}=${token}; Path=/; Secure; SameSite=Lax; Max-Age=${maxAge}`;
export const cookieOf = (req: Request, name: string) =>
  (req.headers.get("cookie") ?? "").split(/;\s*/).find(c => c.startsWith(`${name}=`))?.slice(name.length + 1);
async function readPass(env: HqEnv, req: Request): Promise<Pass | null> {
  const [body, sig] = cookieOf(req, PASS)?.split(".") ?? [];
  if (!body || !sig || !sameText(await hmacHex(passKey(env), body), sig)) return null;
  try {
    const p = JSON.parse(fromB64url(body)) as Pass;
    return typeof p.email === "string" && p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}
const signOutCookies = () => [
  `${PASS}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  `${TOKEN}=; Path=/; Secure; SameSite=Lax; Max-Age=0`,
  `${TOKEN}=; Path=/; Secure; SameSite=None; Max-Age=0`,
];

const passwordEmails = (env: HqEnv) => (env.PASSWORD_SIGNIN ?? "").split(",").map(e => e.trim().toLowerCase()).filter(Boolean);

/** A path on this app, never another site. */
export const safeNext = (raw: unknown) => {
  const s = typeof raw === "string" ? raw : "";
  return /^\/(?![/\\])[^\s]*$/.test(s) && !s.startsWith("/auth/hq/") && !s.startsWith("/login") ? s : "/home";
};

/** HQ's sign-in, back to this path on the host the person is on (old or new, src/domainMove.ts: HQ binds the ticket to
    that origin). */
export function signInUrl(env: HqEnv, next: string, origin = env.WEB_ORIGIN) {
  const back = new URL("/auth/hq/callback", origin);
  back.searchParams.set("next", safeNext(next));
  return `${env.HQ_URL}/api/auth/sso?${new URLSearchParams({ app: "forms", return: back.toString() })}`;
}

/** Pages anyone may open: a form (/forms/<slug>, also embedded on our sites), Nuxt's files, the embed widgets and static files. */
export const isPublicPage = (path: string) =>
  /^\/forms\/[^/]+\/?(_payload\.json)?$/.test(path) && !/^\/forms\/create\b/.test(path)
  || ["/_nuxt/", "/_i18n/", "/__nuxt_island/", "/_fonts/", "/img/", "/forms/assets/", "/widgets/"].some(p => path.startsWith(p))
  || /^\/[^/]+\.(png|svg|ico|avif|webp|jpg|txt|xml|webmanifest|js|css|json)$/.test(path);

/** OpnForm's own sign-up and sign-in calls: off (HQ signs people in). /api/login stays for PASSWORD_SIGNIN. */
const OFF_API = [/^\/api\/register\b/, /^\/api\/password\//, /^\/api\/email\//, /^\/api\/oauth\//, /^\/api\/auth\//, /^\/api\/appsumo\//,
  /^\/api\/moves\//, /^\/api\/mcp-oauth\//, /^\/oauth\//, /^\/mcp\b/, /^\/\.well-known\//];

/** `who`: the signed-in person's email (from the HQ pass), for telemetry; "" for respondents. */
/** `passFor`: the test account's pass, made from OpnForm's answer to its password sign-in (none unless it answered 2xx with a token). */
type Gate = { res: Response; who?: string } | { pass: true; team: boolean; setCookie?: string; passFor?: (res: Response) => Promise<string | undefined>; who?: string };

export type Mint = (body: string, signature: string) => Promise<Response>;

/** Who may go on to the app. `mint` asks the app, from inside, for a session (POST /api/moves/hq-session). */
export async function gate(req: Request, env: HqEnv, url: URL, mint: Mint): Promise<Gate> {
  const path = url.pathname;
  if (path === "/auth/hq/callback") return { res: await callback(req, env, url, mint) };
  if (OFF_API.some(r => r.test(path))) return { res: Response.json({ message: "Sign in from Moves HQ." }, { status: 403 }) };
  if (path === "/api/login") return passwordOnly(req, env);
  if ((path === "/login" || path === "/register") && !url.searchParams.has("password"))
    return { res: await startSignIn(signInUrl(env, "/home", url.origin)) };
  if (path === "/login") return { pass: true, team: false };

  const bearerToken = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)/i)?.[1];
  const bearer = !!bearerToken;
  const api = path.startsWith("/api/") || path.startsWith("/open/") || path.startsWith("/local/temp/");
  // Respondents: a form, its API calls and uploads carry no token. Team calls carry OpnForm's token and need the pass.
  if (api ? !bearer : isPublicPage(path)) return { pass: true, team: false };

  const html = req.method === "GET" && !api;
  const denied = async (status: number, extra: string[] = []) => {
    if (html) return startSignIn(signInUrl(env, path + url.search, url.origin), extra);
    const res = Response.json({ message: "Unauthenticated." }, { status });
    for (const c of extra) res.headers.append("set-cookie", c);
    return res;
  };
  const p = await readPass(env, req);
  if (!p) return { res: await denied(401, api ? signOutCookies() : []) };
  const who = p.email;
  // The token must be the pass's user's: a pass (say the test account's) never carries someone else's token.
  if (api && (!p.uid || tokenUser(bearerToken) !== p.uid)) return { res: await denied(401, signOutCookies()), who };
  if (p.pw || Date.now() - p.chk < CHECK_MS || !env.HQ_RPC) return { pass: true, team: true, who };
  const r = await env.HQ_RPC.checkForms(p.email, p.sid).catch(() => null);
  if (!r) return { pass: true, team: true, who }; // HQ unreachable for a moment: go on, ask again next time
  if (!r.allowed) {
    const res = html ? page(403, "You don't have Forms", "Ask Brahim in HQ if you need Forms.") : Response.json({ message: "Unauthenticated." }, { status: 401 });
    for (const c of signOutCookies()) res.headers.append("set-cookie", c);
    return { res, who };
  }
  // Signed out of HQ (or HQ ended that session): this browser signs in again through HQ.
  if (r.session === "ended") return { res: await denied(401, signOutCookies()), who };
  return { pass: true, team: true, who, setCookie: await passCookie(env, { ...p, chk: Date.now() }) };
}

/** Password sign-in: only the listed test account. Its pass, which HQ never re-checks, is made only from OpnForm's 2xx
    answer, for the token in it, and lasts PW_PASS_HOURS. */
async function passwordOnly(req: Request, env: HqEnv): Promise<Gate> {
  if (req.method !== "POST") return { pass: true, team: false };
  const email = String(((await req.clone().json().catch(() => null)) as { email?: unknown } | null)?.email ?? "").trim().toLowerCase();
  if (!passwordEmails(env).includes(email)) return { res: Response.json({ message: "Sign in from Moves HQ." }, { status: 403 }) };
  const passFor = async (res: Response) => {
    if (!res.ok) return undefined;
    const uid = tokenUser(((await res.clone().json().catch(() => null)) as { token?: string } | null)?.token);
    return uid ? passCookie(env, { email, chk: Date.now(), exp: Date.now() + PW_PASS_HOURS * 3600e3, pw: true, uid }) : undefined;
  };
  return { pass: true, team: false, who: email, passFor };
}

/** /auth/hq/callback?ticket=&next= → OpnForm's token and the HQ pass, then the page. */
async function callback(req: Request, env: HqEnv, url: URL, mint: Mint): Promise<Response> {
  if (!env.HQ_RPC) return page(503, "Sign-in isn't set up", "This app needs its HQ_RPC binding.");
  const r = await env.HQ_RPC.redeemForms(url.searchParams.get("ticket") ?? "", url.origin).catch(() => ({ error: "hq_unreachable" }));
  if ("error" in r)
    return r.error === "no_access"
      ? page(403, "You don't have Forms", "Ask Brahim in HQ if you need Forms.")
      : page(400, "That sign-in didn't work", `Open Forms from HQ again (${r.error}).`);
  // Login CSRF: the ticket must have been asked for by this browser (src/ssoBind.ts).
  if (!(await bound(req, r.bind)))
    return page(400, "Start sign-in again in this browser", "This sign-in link was started somewhere else.", { href: safeNext(url.searchParams.get("next")), label: "Sign in" });
  const body = { email: r.email.trim().toLowerCase(), name: r.name, admin: r.admin, at: Date.now() };
  const res = await mint(JSON.stringify(body), await hqSigned(env.HQ_SESSION_SECRET, body));
  const out = res.ok ? ((await res.json().catch(() => null)) as { token?: string; expires_in?: number } | null) : null;
  const uid = tokenUser(out?.token);
  if (!out?.token || !uid) {
    console.error("[hq] session refused", res.status);
    return res.status === 403
      ? page(403, "Your Forms account is blocked", "Ask Brahim in HQ to turn it back on.")
      : page(502, "That sign-in didn't work", "Open Forms from HQ again in a moment.");
  }
  const go = new Response(null, { status: 302, headers: { location: safeNext(url.searchParams.get("next")), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  go.headers.append("set-cookie", tokenCookie(out.token, Math.max(60, Math.floor(out.expires_in ?? 86400) - 60)));
  go.headers.append("set-cookie", await passCookie(env, { email: body.email, chk: Date.now(), exp: Date.now() + PASS_DAYS * 86400e3, uid, ...(r.sid ? { sid: r.sid } : {}) }));
  go.headers.append("set-cookie", clearNonce);
  return go;
}

/** A JSON value safe inside an inline <script>. */
const inline = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, c => (c === "\u2028" ? "\\u2028" : "\\u2029"));

/** In the app, on a form's own page (a team member opening a form, /forms/<slug>), t.js records no clicks: the page
    marks itself data-track-off, also after the app moves between pages without a load. Same test as isPublicPage. */
const TRACK_OFF = `(function(){function f(){var p=location.pathname;document.documentElement.toggleAttribute("data-track-off",/^\\/forms\\/[^/]+\\/?$/.test(p)&&!/^\\/forms\\/create\\b/.test(p))}var h=history;["pushState","replaceState"].forEach(function(m){var o=h[m];h[m]=function(){var r=o.apply(this,arguments);try{f()}catch(e){}return r}});addEventListener("popstate",f);f()})()`;

/** HQ's address follows the app (HQ's readable /tools/<key>/<path> links): the page posts { type: "hq:path", path } to HQ on load
    and after every in-app move. HQ checks the origin and path itself and drops sign-in paths. */
const pathReporter = (hq: string) => `(function(){try{if(window.parent===window)return;var O=${hq},last="";` +
  `function send(){var u=new URL(location.href);["theme","hqview","embed"].forEach(function(k){u.searchParams.delete(k)});var p=u.pathname+u.search;if(p===last)return;last=p;O.forEach(function(o){window.parent.postMessage({type:"hq:path",path:p},o)})}` +
  `["pushState","replaceState"].forEach(function(m){var f=history[m];history[m]=function(){var r=f.apply(this,arguments);setTimeout(send,0);return r}});` +
  `addEventListener("popstate",send);send()}catch(e){}})();`;

/** Team pages tell HQ they loaded (HQ's Tool.readyMessage). Who may frame what is OpnForm's own (server/plugins/embeddable.js):
    team pages only HQ (NUXT_ALLOWED_EMBED_DOMAINS), forms anywhere.
    Telemetry (README "Telemetry"): only team pages load t.js (page views, errors, vitals, clicks), naming the signed-in
    person. Forms that respondents fill in never load it, so nothing of theirs is recorded in the browser. */
export function framed(res: Response, env: HqEnv, team: boolean, who = "", theme: Theme = "light"): Response {
  if (!team || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
  const out = new Response(res.body, res);
  const hq = JSON.stringify([...new Set([env.HQ_URL, ...HQ_ORIGINS])]); // HQ on either host
  return new HTMLRewriter()
    .on("head", { element: e => {
      e.prepend(themeHead(theme), { html: true });
      e.append(`<script>try{if(window.parent!==window)${hq}.forEach(function(o){window.parent.postMessage({type:"forms:ready"},o)})}catch(e){}${pathReporter(hq)}</script>`, { html: true });
      e.append(`<script>window.mmTelemetryUser=${inline({ who: who.toLowerCase(), team: "" })};try{${TRACK_OFF}}catch(e){}</script>`, { html: true });
      e.append(`<script src="https://t.movesmethodtest.com/t.js" data-app="forms" async></script>`, { html: true });
    } })
    .transform(out);
}

/** A small page for a sign-in that can't go on. Light and dark follow the system. */
export function page(status: number, title: string, note: string, link?: { href: string; label: string }) {
  const esc = (t: string) => t.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Forms</title>
<style>:root{color-scheme:light dark;--bg:#fafafa;--fg:#18181b;--muted:#71717a;--card:#fff;--line:#e4e4e7}@media (prefers-color-scheme:dark){:root{--bg:#09090b;--fg:#fafafa;--muted:#a1a1aa;--card:#18181b;--line:#27272a}}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;padding:16px}
main{max-width:380px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{margin:0;color:var(--muted);overflow-wrap:anywhere}a{display:inline-block;margin-top:16px;color:var(--fg);font-weight:600}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(note)}</p>${link ? `<a href="${esc(link.href)}">${esc(link.label)}</a>` : ""}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
