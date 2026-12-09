/* Telemetry: this app's server points in Analytics Engine `mm_telemetry`, the dataset every Moves Method app shares
   (contract: Moves HQ docs/telemetry.md, server/telemetryLib.ts). Fire-and-forget: never throws, never blocks.
   Layout (fixed): index `<app>:<kind>`; blobs kind, app, name, outcome, message, who, team, version, source, device,
   country, page; doubles value (ms), HTTP status, d3..d5 per kind (ai: in tokens, out tokens, USD; api: units).
   Never record form values, typed text, message bodies, prompts/outputs, tokens, cookies, query strings or money. */

export const APP = "forms"; // telemetryLib.APPS key

type AE = { writeDataPoint(p: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void };
export type TelemetryEnv = { TELEMETRY?: AE; CF_VERSION_METADATA?: { id?: string } };
export type Kind = "fn" | "job" | "mcp" | "ai" | "api" | "db";
export type Outcome = "ok" | "error" | "denied" | "skipped" | "stopped";
export type Point = {
  kind: Kind; name: string; outcome?: Outcome; message?: string; who?: string; team?: string; source?: string;
  page?: string; device?: string; country?: string; ms?: number; status?: number; d3?: number; d4?: number; d5?: number;
};

const s = (x: unknown, n: number) => (x == null ? "" : String(x)).replace(/\s+/g, " ").trim().slice(0, n);
const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);

/** Write one point. `env` may be undefined (tests, local dev without the binding): then it does nothing. */
export function point(env: TelemetryEnv | undefined, p: Point): void {
  try {
    env?.TELEMETRY?.writeDataPoint({
      indexes: [`${APP}:${p.kind}`],
      blobs: [p.kind, APP, s(p.name, 120), p.outcome ?? "ok", s(p.message, 300).split("\n")[0]!, s(p.who, 120).toLowerCase(), s(p.team, 20),
        s(env.CF_VERSION_METADATA?.id, 8), s(p.source, 60), s(p.device, 40), s(p.country, 4), s(p.page, 120)],
      doubles: [Math.max(0, n(p.ms)), n(p.status), n(p.d3), n(p.d4), n(p.d5)],
    });
  } catch { /* telemetry never breaks the app */ }
}

/** Words that follow /forms/ in OpnForm's routes and aren't a form's slug or id. */
const FORM_WORDS = new Set(["create", "assets", "guest", "ai", "import", "templates", "mobile-editor"]);
/** A path without its ids, so routes group: /forms/my-form-x1/show/submissions → /forms/:id/show/submissions, also a
    form's slug (it names the form). Query and hash dropped. */
export function routeOf(path: string): string {
  const segs = (path.split(/[?#]/)[0] ?? "").split("/").map((d, i, all) => {
    if (d && all[i - 1] === "forms" && !FORM_WORDS.has(d)) return ":id";
    try { d = decodeURIComponent(d); } catch { /* keep */ }
    if (!d) return d;
    if (/^[\d.:-]+$/.test(d) || /^[0-9a-f-]{16,}$/i.test(d) || /^[A-Za-z0-9_-]{20,}$/.test(d) || (d.length >= 8 && /\d/.test(d) && /[a-z]/i.test(d) && !/^[a-z]+(-[a-z]+)*\d?$/i.test(d)) || d.includes("@")) return ":id";
    return d.length > 40 ? ":id" : d;
  });
  const out = segs.join("/").slice(0, 110);
  return out.startsWith("/") ? out : `/${out}`;
}

/** ok / denied / error from an HTTP status. */
export const outcomeOf = (status: number): Outcome => (status >= 500 || status === 0 ? "error" : status === 401 || status === 403 ? "denied" : "ok");

/** Who's calling when it isn't a browser: an agent, a script, a service. "" for browsers. */
export function sourceOf(req: Request): string {
  const ua = req.headers.get("user-agent") ?? "";
  if (/Mozilla\//.test(ua)) return "";
  if (/claude/i.test(ua)) return "claude";
  if (/^curl\//i.test(ua)) return "curl";
  return s(ua.split(/[\s/]/)[0] || "service", 60);
}

/** The uptime check's own requests (HQ's collector) are never recorded. */
export const isProbe = (req: Request) => (req.headers.get("user-agent") ?? "").startsWith("mm-telemetry-uptime");

/** Requests that aren't `fn` points: built files (Nuxt's, icons, images, fonts, form assets), HQ's uptime probe, the boot log. */
const STATIC = /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|webmanifest|txt|xml)$/i;
export const skipPoint = (req: Request, path: string) =>
  isProbe(req) || path === "/_boot.log" || STATIC.test(path) || path.endsWith("/_payload.json")
  || ["/_nuxt/", "/_i18n/", "/__nuxt_island/", "/_fonts/", "/img/", "/forms/assets/", "/api/_nuxt_icon/"].some(p => path.startsWith(p));

/** Time `run` and write one point for it (fn, job, mcp, db…); rethrows the error after recording it. */
export async function timed<T>(env: TelemetryEnv | undefined, p: Omit<Point, "ms" | "outcome">, run: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const out = await run();
    point(env, { ...p, outcome: "ok", ms: Date.now() - t0 });
    return out;
  } catch (e) {
    point(env, { ...p, outcome: "error", message: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
    throw e;
  }
}

/** How much of a rate limit the answer says is used, in % (0: not said), for d4 (HQ's docs/telemetry.md): standard
    X-RateLimit-Remaining/Limit headers (HubSpot's too) or Meta's usage headers (the highest of call count, CPU and time). */
export function rateUsed(h: Headers): number {
  const rem = Number(h.get("x-ratelimit-remaining") ?? h.get("ratelimit-remaining") ?? h.get("x-hubspot-ratelimit-remaining") ?? NaN);
  const lim = Number(h.get("x-ratelimit-limit") ?? h.get("ratelimit-limit") ?? h.get("x-hubspot-ratelimit-max") ?? NaN);
  if (Number.isFinite(rem) && Number.isFinite(lim) && lim > 0) return Math.max(0, Math.min(100, Math.round(100 * (1 - rem / lim))));
  let most = 0;
  for (const k of ["x-app-usage", "x-business-use-case-usage", "x-ad-account-usage"]) {
    const v = h.get(k);
    if (v) for (const m of v.matchAll(/"(?:call_count|total_cputime|total_time|acc_id_util_pct)"\s*:\s*([\d.]+)/g)) most = Math.max(most, Number(m[1]) || 0);
  }
  return Math.min(100, Math.round(most));
}

/** `fetch` that writes an `api` point (name `service:operation`) for each outside call; d4 = % of the rate limit used
    when the service says (never "remaining" in d3, which is units). */
export async function apiFetch(env: TelemetryEnv | undefined, name: string, input: RequestInfo | URL, init?: RequestInit, who?: string): Promise<Response> {
  const t0 = Date.now();
  try {
    const r = await fetch(input, init);
    point(env, { kind: "api", name, outcome: r.ok ? "ok" : outcomeOf(r.status) === "ok" ? "error" : outcomeOf(r.status), message: r.ok ? "" : `HTTP ${r.status}`, status: r.status, ms: Date.now() - t0, d4: rateUsed(r.headers), who });
    return r;
  } catch (e) {
    point(env, { kind: "api", name, outcome: "error", message: e instanceof Error ? e.message : String(e), ms: Date.now() - t0, who });
    throw e;
  }
}

/** One model call: name = model id, source = feature, message = provider. Tokens and USD cost from the response. */
export function aiPoint(env: TelemetryEnv | undefined, p: { model: string; feature: string; provider: string; who?: string; ms: number; status?: number; ok?: boolean; error?: string; inTokens?: number; outTokens?: number; usd?: number }): void {
  point(env, { kind: "ai", name: p.model, source: p.feature, message: p.ok === false ? `${p.provider}: ${p.error ?? "failed"}` : p.provider, outcome: p.ok === false ? "error" : "ok", who: p.who, ms: p.ms, status: p.status ?? (p.ok === false ? 0 : 200), d3: p.inTokens, d4: p.outTokens, d5: p.usd });
}

/** Points the container sends to http://telemetry.internal/points (patches/0005, MovesTelemetryServiceProvider): its
    own outside calls (api), slow or failed Postgres statements (db), queue jobs and scheduled tasks (job). Only those kinds, every field capped; the
    container never sends values, bodies or emails, and `who` stays empty. Answers 204. */
export async function containerPoints(env: TelemetryEnv | undefined, req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  let body: { points?: unknown } = {};
  try { body = await req.json() as { points?: unknown }; } catch { return new Response(null, { status: 400 }); }
  const list = Array.isArray(body.points) ? body.points.slice(0, 50) : [];
  for (const raw of list) {
    const p = raw as Record<string, unknown>;
    if (!p || !["api", "db", "job"].includes(String(p.kind)) || !p.name) continue;
    const outcome = (["ok", "error", "denied", "skipped", "stopped"] as const).find(o => o === p.outcome) ?? "ok";
    point(env, { kind: p.kind as Kind, name: String(p.name), outcome, message: String(p.message ?? ""), source: `container:${String(p.source ?? "")}`, ms: n(p.ms), status: n(p.status), d3: n(p.d3), d4: Math.min(100, n(p.d4)), d5: n(p.d5) });
  }
  return new Response(null, { status: 204 });
}
