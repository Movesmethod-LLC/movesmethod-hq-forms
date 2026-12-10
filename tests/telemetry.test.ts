import { expect, test } from "bun:test";
import { framed, type HqEnv } from "../src/hq";
import { containerPoints, routeOf, skipPoint } from "../src/telemetry";

const env: HqEnv = { WEB_ORIGIN: "https://forms.example.com", HQ_URL: "https://hq.example.com", HQ_SESSION_SECRET: "s" };
const html = () => new Response("<html><head><title>x</title></head><body>hi</body></html>", { headers: { "content-type": "text/html" } });

test("routes lose ids and form slugs, keep their words", () => {
  expect(routeOf("/forms/job-application-x1")).toBe("/forms/:id");
  expect(routeOf("/api/forms/contact-us/answer")).toBe("/api/forms/:id/answer");
  expect(routeOf("/forms/my-form/show/submissions")).toBe("/forms/:id/show/submissions");
  expect(routeOf("/forms/create")).toBe("/forms/create");
  expect(routeOf("/api/open/workspaces/12/forms?x=1")).toBe("/api/open/workspaces/:id/forms");
});

test("built files, the boot log and HQ's probe aren't points", () => {
  for (const p of ["/_nuxt/entry.js", "/_i18n/a/en/messages.json", "/__nuxt_island/x", "/forms/x/_payload.json", "/img/moves-forms.svg", "/favicon.ico", "/_boot.log", "/forms/assets/a.png"])
    expect(skipPoint(new Request("https://f.co" + p), p)).toBe(true);
  for (const p of ["/home", "/forms/x", "/api/forms/x/answer"]) expect(skipPoint(new Request("https://f.co" + p), p)).toBe(false);
  expect(skipPoint(new Request("https://f.co/", { headers: { "user-agent": "mm-telemetry-uptime/1" } }), "/")).toBe(true);
});

test("team pages load t.js with who is signed in; forms respondents fill in get nothing", async () => {
  const team = await framed(html(), env, true, "Pat@Example.com").text();
  expect(team).toContain('data-app="forms"');
  expect(team).toContain('"who":"pat@example.com"');
  expect(team).toContain("data-track-off");
  const form = await framed(html(), env, false).text();
  expect(form).not.toContain("t.js");
  expect(form).not.toContain("mmTelemetry");
});

/** Runs the injected HQ script against a fake framed page; returns what it posted and a way to move the page. */
function runInFrame(script: string, href: string) {
  const sent: { msg: { type: string; path?: string }; origin: string }[] = [];
  const win: Record<string, unknown> = { parent: { postMessage: (msg: { type: string }, origin: string) => sent.push({ msg, origin }) } };
  const loc = { href };
  const hist: Record<string, (...a: unknown[]) => void> = { pushState: (_s, _t, u) => { loc.href = new URL(String(u), loc.href).href; }, replaceState: () => {} };
  const later: (() => void)[] = [];
  new Function("window", "location", "history", "addEventListener", "setTimeout", script)(win, loc, hist, () => {}, (f: () => void) => later.push(f));
  return { sent, go: (u: string) => { hist.pushState!(null, "", u); later.splice(0).forEach(f => f()); } };
}

test("team pages tell HQ their path, without HQ's own params; forms respondents fill in don't", async () => {
  const out = await framed(html(), env, true, "pat@example.com").text();
  const script = out.match(/<script>([^<]*hq:path[^<]*)<\/script>/)![1]!;
  const page = runInFrame(script, "https://forms.example.com/home?theme=dark&hqview=1&tab=2");
  const paths = () => page.sent.filter(s => s.msg.type === "hq:path");
  expect(paths().map(s => [s.msg.path, s.origin])).toEqual([["/home?tab=2", "https://hq.example.com"], ["/home?tab=2", "https://movesmethodhq.com"], ["/home?tab=2", "https://hq.movesmethodtest.com"]]);
  page.go("/forms/abc/show");
  expect(paths().at(-1)!.msg.path).toBe("/forms/abc/show");
  expect(page.sent.some(s => s.msg.type === "forms:ready")).toBe(true);
  expect(await framed(html(), env, false).text()).not.toContain("hq:path");
});

test("who can't break out of the inline script", async () => {
  const out = await framed(html(), env, true, "</script><script>alert(1)</script>").text();
  expect(out).not.toContain("</script><script>alert(1)");
});

test("the container's points: api/db/job only, capped, written as app forms", async () => {
  const pts: { indexes?: string[]; blobs?: string[]; doubles?: number[] }[] = [];
  const e = { TELEMETRY: { writeDataPoint: (p: (typeof pts)[number]) => void pts.push(p) } };
  const body = { points: [
    { kind: "api", name: "slack:POST /services/:id", outcome: "ok", source: "api", ms: 120, status: 200, d4: 250 },
    { kind: "db", name: "SELECT forms", outcome: "error", message: "SQLSTATE 57014", source: "cli", ms: 600 },
    { kind: "fn", name: "nope" }, { kind: "view", name: "nope" },
  ] };
  const r = await containerPoints(e, new Request("http://telemetry.internal/points", { method: "POST", body: JSON.stringify(body) }));
  expect(r.status).toBe(204);
  expect(pts.length).toBe(2);
  expect(pts[0]!.indexes).toEqual(["forms:api"]);
  expect(pts[0]!.blobs!.slice(0, 4)).toEqual(["api", "forms", "slack:POST /services/:id", "ok"]);
  expect(pts[0]!.blobs![8]).toBe("container:api");
  expect(pts[0]!.doubles![3]).toBe(100); // rate limit % used, capped
  expect(pts[1]!.blobs![3]).toBe("error");
});
