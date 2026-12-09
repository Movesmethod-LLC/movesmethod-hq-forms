/* Moves Forms: OpnForm on Cloudflare. One container (Dockerfile) runs nginx (8080) in front of the Laravel API
   (php-fpm), its queue worker and scheduler, and the Nuxt app, with a local Redis; Postgres is Neon and files are in the
   R2 bucket movesmethod-forms (OpnForm's own S3 storage with an R2 key: uploads go straight from the browser to R2).
   This Worker signs the team in through Moves HQ (src/hq.ts) and answers the container's mail.internal: raw MIME from
   the SMTP relay (container/smtp-relay.mjs), sent through Cloudflare Email Service. */
import { Container, getContainer, switchPort } from "@cloudflare/containers";
import PostalMime from "postal-mime";
import { framed, gate, type HqEnv } from "./hq";

export { ContainerProxy } from "@cloudflare/containers";

interface Env extends HqEnv {
  FORMS: DurableObjectNamespace<OpnForm>;
  EMAIL: SendEmail;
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
      APP_URL: env.WEB_ORIGIN, FRONT_URL: env.WEB_ORIGIN,
      LOG_CHANNEL: "stderr", LOG_LEVEL: "warning",
      DB_CONNECTION: "pgsql", DATABASE_URL: env.DATABASE_URL,
      REDIS_HOST: "127.0.0.1", CACHE_DRIVER: "redis", CACHE_STORE: "redis", QUEUE_CONNECTION: "redis", SESSION_DRIVER: "redis",
      MAIL_MAILER: "smtp", MAIL_HOST: "127.0.0.1", MAIL_PORT: "2525",
      MAIL_FROM_ADDRESS: env.MAIL_FROM, MAIL_FROM_NAME: env.MAIL_FROM_NAME,
      FILESYSTEM_DRIVER: "s3", AWS_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
      AWS_DEFAULT_REGION: "auto", AWS_BUCKET: env.R2_BUCKET, AWS_ENDPOINT: env.R2_ENDPOINT, AWS_USE_PATH_STYLE_ENDPOINT: "true",
      JWT_SECRET: env.JWT_SECRET, JWT_TTL: "1440", JWT_SKIP_IP_UA_VALIDATION: "true",
      SELF_HOSTED: "true", OPNFORM_TELEMETRY_DISABLED: "true", SHOW_OFFICIAL_TEMPLATES: "true", TRUSTED_PROXIES: "*",
      HQ_SESSION_SECRET: env.HQ_SESSION_SECRET,
      // Nuxt
      NUXT_PUBLIC_APP_URL: env.WEB_ORIGIN, NUXT_PUBLIC_API_BASE: `${env.WEB_ORIGIN}/api`, NUXT_PRIVATE_API_BASE: "http://127.0.0.1:8080/api",
      NUXT_PUBLIC_ENV: "production", NUXT_PUBLIC_SELF_HOSTED_NAME: "Moves Forms",
      NUXT_PUBLIC_SELF_HOSTED_LOGO_URL: `${env.WEB_ORIGIN}/img/moves-forms.svg`,
      NUXT_ALLOWED_EMBED_DOMAINS: new URL(env.HQ_URL).host,
    };
  }
}

// Assigned, not a static class field: the library registers handlers through its static setter.
OpnForm.outboundByHost = { "mail.internal": (req: Request, env: Env) => mail(req, env) };

const KEEP_WARM = "*/4 * * * *";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.origin !== env.WEB_ORIGIN) return Response.redirect(env.WEB_ORIGIN + url.pathname + url.search, 301);
    const box = getContainer(env.FORMS, "forms");
    // Laravel's rate limits key on the client IP (TRUSTED_PROXIES): pass the real one.
    req = new Request(req);
    req.headers.set("x-forwarded-for", req.headers.get("cf-connecting-ip") ?? "");
    const mint = (body: string, signature: string) => box.fetch(switchPort(new Request("http://container/api/moves/hq-session", {
      method: "POST", body, headers: { "content-type": "application/json", accept: "application/json", "x-hq-signature": signature },
    }), 8080));
    // The container's boot log (container/start.sh), for whoever holds HQ_SESSION_SECRET.
    if (url.pathname === "/_boot.log")
      return req.headers.get("x-boot-log") === env.HQ_SESSION_SECRET ? box.fetch(switchPort(req, 8080)) : new Response("Not found", { status: 404 });
    const g = await gate(req, env, url, mint);
    if ("res" in g) return g.res;
    let res = framed(await box.fetch(switchPort(req, 8080)), env, g.team);
    if (g.setCookie) {
      res = new Response(res.body, res);
      res.headers.append("set-cookie", g.setCookie);
    }
    return res;
  },
  async scheduled(c: ScheduledController, env: Env, ctx: ExecutionContext) {
    // Every 4 minutes: keeps the container and its database awake (Neon sleeps after 5 idle minutes).
    if (c.cron === KEEP_WARM)
      ctx.waitUntil(getContainer(env.FORMS, "forms").fetch(switchPort(new Request("http://container/api/healthcheck"), 8080))
        .then(r => r.body?.cancel(), e => console.error("[warm]", e)));
  },
};
