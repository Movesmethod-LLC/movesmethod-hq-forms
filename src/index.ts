/* Moves Forms: OpnForm on Cloudflare. One container (Dockerfile) runs nginx (8080) in front of the Laravel API
   (php-fpm), its queue worker and scheduler, and the Nuxt app, with a local Redis; Postgres is Neon and files are in the
   R2 bucket movesmethod-forms (OpnForm's own S3 storage with an R2 key: uploads go straight from the browser to R2).
   This Worker signs the team in through Moves HQ (src/hq.ts) and answers the container's mail.internal: raw MIME from
   the SMTP relay (container/smtp-relay.mjs), sent through Cloudflare Email Service, and telemetry.internal: the
   container's own telemetry points (patches/0005). Telemetry: README "Telemetry". */
import { Container, switchPort } from "@cloudflare/containers";
import { WorkerEntrypoint } from "cloudflare:workers";
import PostalMime from "postal-mime";
import { framed, gate, hqSigned, type HqEnv } from "./hq";
import { CSS_PATH, HQ_CSS, themeCookie, themeOf } from "./theme";
import { fromContainer, type HiringRpc, jobsRoute } from "./hiring";
import { steady } from "./steady";
import { askApp } from "./hiringForms";
import { callFn, functionsFor, type McpDeps } from "./mcp";
import { EMBED_PATH, embedScript } from "./embed";
import { HQ_ORIGINS, movedHost, servedOrigin } from "./domainMove";
import { containerPoints, outcomeOf, point, routeOf, skipPoint, sourceOf, timed, type TelemetryEnv } from "./telemetry";

export { ContainerProxy } from "@cloudflare/containers";

interface Env extends HqEnv, TelemetryEnv {
  FORMS: DurableObjectNamespace<OpnForm>;
  EMAIL: SendEmail;
  /** Hiring's FormsHiringRpc (src/hiring.ts). */
  HIRING?: HiringRpc;
  MAIL_FROM: string;
  MAIL_FROM_NAME: string;
  R2_ENDPOINT: string;
  R2_BUCKET: string;
  // Secrets (wrangler secret put)
  DATABASE_URL: string;
  APP_KEY: string;
  JWT_SECRET: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
}

async function mail(req: Request, env: Env): Promise<Response> {
  const { to, raw } = await req.json<{ from: string; to: string[]; raw: string }>();
  const m = await PostalMime.parse(raw);
  const reply = m.replyTo?.[0];
  const replyTo = reply?.address ? (reply.name ? { email: reply.address, name: reply.name } : reply.address) : undefined;
  await env.EMAIL.send({
    to: to.filter(Boolean),
    from: { email: env.MAIL_FROM, name: env.MAIL_FROM_NAME },
    subject: m.subject ?? "(no subject)",
    text: m.text ?? undefined,
    html: m.html ?? undefined,
    ...(replyTo ? { replyTo } : {}),
  } as Parameters<SendEmail["send"]>[0]);
  return new Response("ok");
}

export class OpnForm extends Container<Env> {
  defaultPort = 8080;
  // Kept awake (the */4 cron below pings it), so nobody waits for it to start; sleeps only if that stops.
  sleepAfter = "1h";

  override onStop(p: { exitCode: number; reason: string }) { console.error("[container] stopped", JSON.stringify(p)); }
  override onError(e: unknown) { console.error("[container] error", String(e)); throw e; }

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      APP_NAME: "Moves Forms", APP_ENV: "production", APP_DEBUG: "false", APP_KEY: env.APP_KEY,
      // Links the app writes (share links, emails, Slack) name WEB_ORIGIN, the new host; the old one serves too (src/domainMove.ts).
      APP_URL: env.WEB_ORIGIN, FRONT_URL: env.WEB_ORIGIN,
      LOG_CHANNEL: "stderr", LOG_LEVEL: "warning",
      DB_CONNECTION: "pgsql", DATABASE_URL: env.DATABASE_URL, DB_PERSISTENT: "true",
      REDIS_HOST: "127.0.0.1", CACHE_DRIVER: "redis", CACHE_STORE: "redis", QUEUE_CONNECTION: "redis", SESSION_DRIVER: "redis",
      MAIL_MAILER: "smtp", MAIL_HOST: "127.0.0.1", MAIL_PORT: "2525",
      MAIL_FROM_ADDRESS: env.MAIL_FROM, MAIL_FROM_NAME: env.MAIL_FROM_NAME,
      FILESYSTEM_DRIVER: "s3", AWS_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
      AWS_DEFAULT_REGION: "auto", AWS_BUCKET: env.R2_BUCKET, AWS_ENDPOINT: env.R2_ENDPOINT, AWS_USE_PATH_STYLE_ENDPOINT: "true",
      JWT_SECRET: env.JWT_SECRET, JWT_TTL: "1440", JWT_SKIP_IP_UA_VALIDATION: "true",
      SELF_HOSTED: "true", OPNFORM_TELEMETRY_DISABLED: "true", SHOW_OFFICIAL_TEMPLATES: "true", TRUSTED_PROXIES: "*",
      HQ_SESSION_SECRET: env.HQ_SESSION_SECRET,
      // patches/0005: where the app posts its telemetry points (any address; the Host header telemetry.internal picks the handler)
      MOVES_TELEMETRY_SINK: "203.0.113.1",
      // Nuxt
      // The browser calls the API on the host it loaded from ("/api"), so a page on the old host (a form embedded there, a
      // team page framed by the old HQ) keeps its own cookies and never calls across hosts.
      NUXT_PUBLIC_APP_URL: env.WEB_ORIGIN, NUXT_PUBLIC_API_BASE: "/api", NUXT_PRIVATE_API_BASE: "http://127.0.0.1:8080/api",
      NUXT_PUBLIC_ENV: "production", NUXT_PUBLIC_SELF_HOSTED_NAME: "Moves Forms",
      NUXT_PUBLIC_SELF_HOSTED_LOGO_URL: `${env.WEB_ORIGIN}/img/moves-forms.svg`,
      // Team pages may be framed by HQ on either host (forms themselves anywhere).
      NUXT_ALLOWED_EMBED_DOMAINS: [...new Set([new URL(env.HQ_URL).host, ...HQ_ORIGINS.map(o => new URL(o).host)])].join(","),
    };
  }
}

/** An `api` point for one of the container's calls to the Worker's internal hosts, with its status. */
async function served(env: Env, name: string, run: () => Promise<Response>): Promise<Response> {
  const t0 = Date.now();
  try {
    const res = await run();
    point(env, { kind: "api", name, outcome: res.ok ? "ok" : "error", message: res.ok ? "" : `HTTP ${res.status}`, status: res.status, ms: Date.now() - t0 });
    return res;
  } catch (e) {
    point(env, { kind: "api", name, outcome: "error", message: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
    throw e;
  }
}

// Assigned, not a static class field: the library registers handlers through its static setter.
OpnForm.outboundByHost = {
  "mail.internal": (req: Request, env: Env) => served(env, "email:send", () => mail(req, env)),
  "telemetry.internal": (req: Request, env: Env) => containerPoints(env, req), // the app's own points (patches/0005)
  "hq.internal": (req: Request, env: Env) => served(env, "hiring:addApplicant", () => fromContainer(req, env.HIRING)), // Send to Hiring (patches/0007)
};

const KEEP_WARM = "*/4 * * * *";

/** HQ's sign-in calls as `api` points (hq:redeemForms, hq:checkForms). */
const timedRpc = (env: Env): HqEnv["HQ_RPC"] => {
  const rpc = env.HQ_RPC;
  return rpc && {
    redeemForms: (ticket, origin) => timed(env, { kind: "api", name: "hq:redeemForms" }, () => rpc.redeemForms(ticket, origin)),
    checkForms: (email, sid) => timed(env, { kind: "api", name: "hq:checkForms", who: email }, () => (sid ? rpc.checkForms(email, sid) : rpc.checkForms(email))),
  };
};

/** Moves HQ Hiring's view of a job's forms (src/hiringForms.ts, patches/0008): reachable only over Hiring's FORMS binding. */
export class HiringFormsRpc extends WorkerEntrypoint<Env> {
  private ask(name: string, who: string, a: Parameters<typeof askApp>[2]) {
    const c = box(this.env);
    return timed(this.env, { kind: "fn", name: `rpc:hiringForms.${name}`, who }, () => askApp(this.env.HQ_SESSION_SECRET, req => c.fetch(switchPort(req, 8080)), a));
  }
  forms(jobId: number) { return this.ask("forms", "", { action: "list", jobId }); }
  link(email: string, formId: number, jobId: number, jobTitle: string) { return this.ask("link", email, { action: "link", email, formId, jobId, jobTitle }); }
  unlink(email: string, formId: number, jobId: number) { return this.ask("unlink", email, { action: "unlink", email, formId, jobId }); }
  /** Whether HQ lets this person into Forms (its `forms` tool): without it the editor overlay can't sign them in. */
  async canUse(email: string): Promise<{ allowed: boolean }> {
    const rpc = timedRpc(this.env);
    if (!rpc || !email) return { allowed: false };
    return rpc.checkForms(email).then(r => ({ allowed: !!r?.allowed }), () => ({ allowed: false }));
  }
}

/** HQ's MCP (src/mcp.ts, HQ's docs/app-mcp.md): every function of Forms as the person, over HQ's APP_MCP_FORMS binding
    only. The person is HQ's (`checkForms`), their OpnForm session is made the way a sign-in makes it, and the calls go
    to the container directly, so the browser's gate (src/hq.ts) never sees them; OpnForm's own roles apply. */
export class HqMcpRpc extends WorkerEntrypoint<Env> {
  private deps(): McpDeps {
    const env = this.env, c = box(env);
    return {
      allowed: async email => !!(await timedRpc(env)?.checkForms(email))?.allowed,
      token: async email => {
        const b = { email, name: email.split("@")[0]!, admin: false, at: Date.now() }; // admin:false never lowers an existing role
        const res = await c.fetch(switchPort(new Request("http://container/api/moves/hq-session", {
          method: "POST", body: JSON.stringify(b),
          headers: { "content-type": "application/json", accept: "application/json", "x-hq-signature": await hqSigned(env.HQ_SESSION_SECRET, b) },
        }), 8080));
        const out = res.ok ? await res.json<{ token?: string }>().catch(() => null) : (await res.body?.cancel(), null);
        return out?.token ?? null;
      },
      app: req => steady(req.method, () => c.fetch(switchPort(req, 8080))),
    };
  }
  async functions(email: string) {
    return timed(this.env, { kind: "mcp", name: "hqMcp:functions", who: email }, () => functionsFor(this.deps(), email));
  }
  async call(email: string, fn: string, args: unknown, opts: { write: boolean; via: string }) {
    const t0 = Date.now(), r = await callFn(this.deps(), email, fn, args, { write: !!opts?.write, via: String(opts?.via ?? "agent").slice(0, 40) });
    point(this.env, { kind: "mcp", name: `hqMcp:${String(fn).slice(0, 60)}`, who: email, source: String(opts?.via ?? "agent").slice(0, 40),
      outcome: "error" in r ? outcomeOf(r.status) : "ok", status: "error" in r ? r.status : 200, message: "error" in r ? r.error : "", ms: Date.now() - t0 });
    return r;
  }
}

/* Telemetry: one `fn` point per request a person, respondent or service makes, by route without ids, slugs or query,
   with who (the HQ pass); not for built files (skipPoint). */
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const t0 = Date.now(), path = new URL(req.url).pathname, seen = { who: "" };
    const write = (status: number, err?: unknown) => {
      if (skipPoint(req, path)) return;
      point(env, { kind: "fn", name: `${req.method} ${routeOf(path)}`, outcome: err ? "error" : outcomeOf(status), message: err ? (err instanceof Error ? err.message : String(err)) : status >= 400 ? `HTTP ${status}` : "",
        status, ms: Date.now() - t0, who: seen.who, source: sourceOf(req), country: (req.cf as { country?: string } | undefined)?.country });
    };
    try {
      const res = await handle(req, env, seen);
      write(res.status);
      return res;
    } catch (e) {
      write(500, e);
      throw e;
    }
  },
  async scheduled(c: ScheduledController, env: Env, ctx: ExecutionContext) {
    // Every 4 minutes: keeps the container and its database awake (Neon sleeps after 5 idle minutes).
    if (c.cron === KEEP_WARM)
      ctx.waitUntil(timed(env, { kind: "job", name: "cron:keep-warm" }, () => box(env).fetch(switchPort(new Request("http://container/api/healthcheck"), 8080))
        .then(r => { r.body?.cancel(); if (!r.ok) throw new Error(`HTTP ${r.status}`); })).catch(e => console.error("[warm]", e)));
  },
};

/** The one container, in Western Europe next to its database (Neon, Frankfurt): every query is a round trip, so from
    another continent a page took seconds. A new name because a Durable Object stays where it was first made. */
const box = (env: Env) => env.FORMS.get(env.FORMS.idFromName("forms-weur"), { locationHint: "weur" });

/** Built files (/_nuxt/<hash>.js…) never change under their name: kept in Cloudflare's cache near the person, so a
    page's dozens of them don't each go to the container. */
const isBuilt = (path: string) => /^\/(_nuxt|_fonts)\/[^?]+\.(js|css|woff2?|svg|png|webp|json)$/.test(path);

async function cached(req: Request, load: () => Promise<Response>): Promise<Response> {
  const cache = (caches as unknown as { default: Cache }).default, key = new Request(new URL(req.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await load();
  if (res.ok && /immutable/.test(res.headers.get("cache-control") ?? "")) await cache.put(key, res.clone());
  return res;
}

async function handle(req: Request, env: Env, seen: { who: string }): Promise<Response> {
  const url = new URL(req.url);
  if (!servedOrigin(url.origin, env.WEB_ORIGIN)) return Response.redirect(env.WEB_ORIGIN + url.pathname + url.search, 301);
  const onNew = movedHost(req, env.WEB_ORIGIN); // the old host's page loads → forms.movesmethodhq.com (src/domainMove.ts)
  if (onNew) return onNew;
  // embed.js frames the host it was loaded from: an app on the old host keeps the old host (same site, its session).
  if (url.pathname === EMBED_PATH)
    return new Response(embedScript(url.origin), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
  if (url.pathname === CSS_PATH)
    return new Response(HQ_CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" } });
  const container = box(env);
  if (req.method === "GET" && isBuilt(url.pathname)) return cached(req, () => steady("GET", () => container.fetch(switchPort(req, 8080))));
  // Laravel's rate limits key on the client IP (TRUSTED_PROXIES): pass the real one.
  req = new Request(req);
  req.headers.set("x-forwarded-for", req.headers.get("cf-connecting-ip") ?? "");
  const mint = (body: string, signature: string) => container.fetch(switchPort(new Request("http://container/api/moves/hq-session", {
    method: "POST", body, headers: { "content-type": "application/json", accept: "application/json", "x-hq-signature": signature },
  }), 8080));
  // The container's boot log (container/start.sh), for whoever holds HQ_SESSION_SECRET.
  if (url.pathname === "/_boot.log")
    return req.headers.get("x-boot-log") === env.HQ_SESSION_SECRET ? container.fetch(switchPort(req, 8080)) : new Response("Not found", { status: 404 });
  const g = await gate(req, { ...env, HQ_RPC: timedRpc(env) }, url, mint);
  seen.who = g.who ?? "";
  if ("res" in g) return g.res;
  if (url.pathname === "/_moves/hiring/jobs" && g.team) return jobsRoute(g.who ?? "", env.HIRING);
  const { theme, fromUrl } = themeOf(url, req.headers.get("cookie"));
  let res = framed(await steady(req.method, () => container.fetch(switchPort(req, 8080))), env, g.team, g.who, theme);
  const cookies = [g.setCookie, g.passFor && (await g.passFor(res)), fromUrl && g.team && themeCookie(theme)].filter((c): c is string => !!c);
  if (cookies.length) {
    res = new Response(res.body, res);
    for (const c of cookies) res.headers.append("set-cookie", c);
  }
  return res;
}
