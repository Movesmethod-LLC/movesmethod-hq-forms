/* HQ's MCP reaches Forms here (HQ docs/app-mcp.md, Brahim 2026-12-11: "Every piece of data on HQ needs to be accessible via
   MCP, at least read, but write should be available as well, based on the user's access levels"). Forms is OpnForm, so
   there is no function registry: this is a curated set of named functions, each a call to OpnForm's own API (the one its
   Nuxt app uses) made *as the person*:

   1. HQ names the person (their HQ email); HQ's `checkForms` says whether they may use Forms (the `forms` tool). No: 403.
   2. They get their OpnForm session the way a sign-in does (POST /api/moves/hq-session, signed with HQ_SESSION_SECRET;
      the same user, in the same shared workspace, with the same role). Every call carries that user's JWT, so OpnForm's own
      policies decide (workspace member, read-only members can't write, only forms of their workspace) exactly as in the UI.
   3. Not `write`: only queries run. Every mutation is refused with 403 before anything is asked.
   Nothing here reads OpnForm's database or storage directly; answers drop what the UI would not show that person (form
   passwords, workspace settings, integration secrets). Files (voice, video, uploads) come back as OpnForm's own signed
   links, good for 10 minutes. Pure apart from `deps`, so the tests run without a container. */

export type AppFn = { name: string; kind: "query" | "mutation" | "action"; doc: string; args?: string };
export type Answer = { value: unknown } | { error: string; status: number };

export type McpDeps = {
  /** Whether HQ lets this person into Forms (FormsRpc.checkForms). */
  allowed(email: string): Promise<boolean>;
  /** Their OpnForm JWT (POST /api/moves/hq-session); null when OpnForm refused (blocked account, bad signature). */
  token(email: string): Promise<string | null>;
  /** One request to OpnForm's API inside the container. */
  app(req: Request): Promise<Response>;
};

/** A refusal that is text for the agent, with an HTTP-like status. */
export class McpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

type Args = Record<string, unknown>;
type Ctx = { deps: McpDeps; email: string; token: string };
type Def = AppFn & { run: (c: Ctx, a: Args) => Promise<unknown> };

const lc = (s: unknown) => String(s ?? "").trim().toLowerCase();
const BASE = "http://container/api";
/** Question types whose answers are files (OpnForm's MediaRecordingFields::FILE_ANSWER_TYPES). */
const FILE_TYPES = new Set(["files", "signature", "audio_recording", "video_recording"]);
/** Text answers (CSV exports) are cut here; the rest is a request for a narrower export. */
const MAX_TEXT = 200_000;

// ---------------------------------------------------------------- OpnForm calls

type Reply = { status: number; json: unknown; text: string };

/** The person's session is kept for a few minutes in this isolate: hq-session allows 60 calls a minute for every caller. */
const SESSIONS = new Map<string, { token: string; exp: number }>();
export const forgetSessions = () => SESSIONS.clear();

async function session(deps: McpDeps, email: string, fresh = false): Promise<string> {
  const hit = SESSIONS.get(email);
  if (!fresh && hit && hit.exp > Date.now()) return hit.token;
  const token = await deps.token(email);
  if (!token) throw new McpError("Forms refused to sign this person in (their account may be blocked).", 403);
  if (SESSIONS.size > 200) SESSIONS.clear();
  SESSIONS.set(email, { token, exp: Date.now() + 10 * 60e3 });
  return token;
}

/** First readable reason in a Laravel error answer. */
function reason(json: unknown, text: string, status: number): string {
  const j = (json && typeof json === "object" ? json : {}) as { message?: unknown; errors?: unknown };
  const errs = j.errors && typeof j.errors === "object" ? Object.values(j.errors as Record<string, unknown>).flat().map(String).slice(0, 5) : [];
  const msg = typeof j.message === "string" && j.message ? j.message : "";
  const out = [msg, ...errs.filter(e => e !== msg)].filter(Boolean).join(" ");
  return (out || (/^\s*[<{]/.test(text) ? "" : text.slice(0, 200)) || `Forms answered ${status}`).slice(0, 600);
}

async function send(c: Ctx, method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<Reply> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  const once = async (token: string) => {
    const res = await c.deps.app(new Request(`${BASE}${path}${qs.size ? `?${qs}` : ""}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* not JSON (a CSV) */ }
    return { status: res.status, json, text };
  };
  let r = await once(c.token);
  if (r.status === 401) { c.token = await session(c.deps, c.email, true); r = await once(c.token); }
  if (r.status < 200 || r.status >= 300) {
    const why = reason(r.json, r.text, r.status);
    if (r.status === 401) throw new McpError("Forms did not accept this person's session. Try again.", 401);
    if (r.status === 403) throw new McpError(`Forms says no: ${why}`, 403);
    if (r.status === 404) throw new McpError("Not found in Forms (a form, submission or workspace this person can't open).", 404);
    if (r.status === 429) throw new McpError("Forms is rate limiting this person. Wait a minute.", 429);
    if (r.status >= 500) throw new McpError("Something went wrong in Forms.", 502);
    throw new McpError(why, r.status);
  }
  return r;
}
const get = async (c: Ctx, path: string, query?: Record<string, unknown>) => (await send(c, "GET", path, undefined, query)).json;

// ---------------------------------------------------------------- arguments

const obj = (v: unknown): Args => (v && typeof v === "object" && !Array.isArray(v) ? (v as Args) : {});
const need = (a: Args, k: string): unknown => { if (a[k] === undefined || a[k] === null || a[k] === "") throw new McpError(`${k} is required.`, 400); return a[k]; };
const posInt = (v: unknown, k: string): number => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new McpError(`${k} must be a positive whole number.`, 400); return n; };
const optInt = (v: unknown, k: string, max = 1000): number | undefined => (v === undefined || v === null || v === "" ? undefined : Math.min(posInt(v, k), max));
const enumOf = <T extends string>(v: unknown, k: string, all: readonly T[]): T => { if (!all.includes(v as T)) throw new McpError(`${k} must be one of: ${all.join(", ")}.`, 400); return v as T; };
const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n…cut: export fewer submissions or columns for the rest.` : s);

/** A form named by its id or its share slug (what's after /forms/ in its link). */
async function formId(c: Ctx, ref: unknown): Promise<number> {
  const s = String(ref ?? "").trim().replace(/^.*\/forms\//, "").replace(/[/?#].*$/, "");
  if (!s) throw new McpError("form is required: a form id or its slug (forms lists them).", 400);
  if (/^\d+$/.test(s)) return Number(s);
  for (const w of await workspaces(c))
    for (let page = 1; page <= 20; page++) {
      const r = obj(await get(c, `/open/workspaces/${w.id}/forms`, { per_page: 100, page }));
      const rows = Array.isArray(r.data) ? (r.data as Args[]) : [];
      const hit = rows.find(f => String(f.slug) === s);
      if (hit) return Number(hit.id);
      if (rows.length < 100) break;
    }
  throw new McpError(`No form "${s}" in this person's workspaces.`, 404);
}

type Ws = { id: number; name: string; role: string };
async function workspaces(c: Ctx): Promise<Ws[]> {
  const rows = (await get(c, "/open/workspaces")) as unknown;
  const list = Array.isArray(rows) ? rows : Array.isArray(obj(rows).data) ? (obj(rows).data as unknown[]) : [];
  return list.map(w => obj(w)).map(w => ({ id: Number(w.id), name: String(w.name ?? ""), role: w.is_admin ? "admin" : w.is_readonly ? "readonly" : "user" }));
}
async function workspaceOf(c: Ctx, ref: unknown): Promise<Ws> {
  const all = await workspaces(c);
  if (!all.length) throw new McpError("This person has no Forms workspace yet.", 404);
  if (ref === undefined || ref === null || ref === "") return all[0]!;
  const w = all.find(x => String(x.id) === String(ref) || lc(x.name) === lc(ref));
  if (!w) throw new McpError(`No workspace "${String(ref)}". They have: ${all.map(x => `${x.id} ${x.name}`).join(", ")}.`, 404);
  return w;
}

// ---------------------------------------------------------------- shaping (what the UI shows, no more)

/** A form as the editor shows it, without the respondents' password or the workspace's settings. */
function shapeForm(raw: unknown): Args {
  const f = { ...obj(obj(raw).data ?? raw) };
  const w = obj(f.workspace);
  delete f.password;
  delete f.cleanings;
  f.workspace = { id: f.workspace_id ?? w.id, name: w.name };
  if (f.has_password === undefined) f.has_password = false;
  return f;
}

/** One question, short: enough to read a form and to find what to change. `full` returns OpnForm's whole definition. */
function question(p: unknown, full: boolean): Args {
  const q = obj(p);
  if (full) return q;
  const type = String(q.type ?? "");
  const options = (obj(q[type]).options as unknown[] | undefined)?.map(o => String(obj(o).name ?? o)) ?? undefined;
  return {
    id: q.id, name: q.name, type, required: !!q.required, hidden: !!q.hidden,
    ...(q.help ? { help: q.help } : {}), ...(options ? { options } : {}),
    ...(q.logic && Object.keys(obj(q.logic)).length ? { logic: true } : {}),
    ...(q.width && q.width !== "full" ? { width: q.width } : {}),
  };
}
const questionsOf = (form: Args): Args[] => (Array.isArray(form.properties) ? (form.properties as Args[]) : []);

/** Settings that look like secrets are never returned (an integration's webhook keys and tokens). */
const SECRET = /secret|token|password|api[_-]?key|authorization|webhook_url|signing/i;
function redact(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return v.map(x => redact(x, depth + 1));
  if (!v || typeof v !== "object" || depth > 6) return v;
  return Object.fromEntries(Object.entries(v as Args).map(([k, x]) => [k, SECRET.test(k) && x ? "(hidden)" : redact(x, depth + 1)]));
}

const FORM_DEFAULTS = {
  visibility: "draft", language: "en", theme: "default", presentation_style: "classic", width: "centered", size: "md", border_radius: "small",
  dark_mode: "light", color: "#2563EB", uppercase_labels: false, no_branding: false, transparent_background: false,
};

/** The form as the editor holds it, ready to change and PUT back (what the UI does on every save). */
async function editable(c: Ctx, id: number): Promise<Args> {
  const f = obj(await get(c, `/open/forms/${id}`));
  const form = { ...f };
  delete form.password; // only sent when the person sets one
  return form;
}
async function saveForm(c: Ctx, id: number, form: Args): Promise<Args> {
  const r = obj((await send(c, "PUT", `/open/forms/${id}`, form)).json);
  return { message: r.message ?? "Form updated.", form: shapeForm(r.form) };
}
const newId = () => crypto.randomUUID();

/** A new or changed question as OpnForm wants it: `options` (a list of names) becomes the select block. */
function normalizeQuestion(q: Args, base?: Args): Args {
  const out: Args = { ...(base ?? { hidden: false, required: false }), ...q };
  const { options, ...rest } = out as Args & { options?: unknown };
  const type = String(rest.type ?? "");
  if (Array.isArray(options)) {
    if (type !== "select" && type !== "multi_select") throw new McpError("options is for select and multi_select questions only.", 400);
    rest[type] = { options: options.map(o => (typeof o === "string" ? { id: o, name: o } : o)) };
  }
  if (!rest.id) rest.id = newId();
  return rest;
}

// ---------------------------------------------------------------- functions

const FORM = "form: a form id or its slug (forms lists them)";
const defs: Def[] = [
  // ---- reads
  { name: "me", kind: "query", doc: "Who this person is in Forms and the workspaces they can use, each with their role (admin, user or readonly: readonly can't change anything).", args: "{}",
    run: async c => {
      const u = obj(await get(c, "/user"));
      return { id: u.id, name: u.name, email: u.email, workspaces: await workspaces(c) };
    } },
  { name: "workspace_members", kind: "query", doc: "The people in a workspace (name, email, role).", args: "{ workspace?: id or name (the first one when left out) }",
    run: async (c, a) => {
      const w = await workspaceOf(c, a.workspace);
      const rows = (await get(c, `/open/workspaces/${w.id}/users`)) as unknown;
      const list = Array.isArray(rows) ? rows : Array.isArray(obj(rows).data) ? (obj(rows).data as unknown[]) : [];
      return { workspace: w.name, members: list.map(u => obj(u)).map(u => ({ id: u.id, name: u.name, email: u.email, role: u.role ?? obj(u.pivot).role })) };
    } },
  { name: "forms", kind: "query", doc: "The forms in a workspace, newest edit first, with views, submissions and share link. `search` matches title, slug and tags.", args: "{ workspace?: id or name, search?: text, page?: 1, per_page?: 1-100 (default 25) }",
    run: async (c, a) => {
      const w = await workspaceOf(c, a.workspace);
      const per = optInt(a.per_page, "per_page", 100) ?? 25, search = lc(a.search);
      const page = optInt(a.page, "page", 10_000) ?? 1;
      if (!search) {
        const r = obj(await get(c, `/open/workspaces/${w.id}/forms`, { per_page: per, page }));
        return { workspace: w.name, forms: r.data ?? [], total: obj(r.meta).total ?? undefined, page: obj(r.meta).current_page ?? 1 };
      }
      // Count every match across source pages, but keep only the requested page.
      const offset = (page - 1) * per, hits: Args[] = [];
      let total = 0;
      for (let sourcePage = 1; sourcePage <= 20; sourcePage++) {
        const rows = (obj(await get(c, `/open/workspaces/${w.id}/forms`, { per_page: 100, page: sourcePage })).data ?? []) as Args[];
        for (const f of rows) {
          if (!`${f.title} ${f.slug} ${(Array.isArray(f.tags) ? f.tags : []).join(" ")}`.toLowerCase().includes(search)) continue;
          if (total >= offset && hits.length < per) hits.push(f);
          total++;
        }
        if (rows.length < 100) break;
      }
      return { workspace: w.name, forms: hits, total, page };
    } },
  { name: "form", kind: "query", doc: "One form's whole definition as its editor holds it (title, visibility, look, submit and closing settings, questions, logic), with counts and share link. The respondents' password is never returned (has_password says if one is set).", args: `{ ${FORM} }`,
    run: async (c, a) => shapeForm(await get(c, `/open/forms/${await formId(c, need(a, "form"))}`)) },
  { name: "form_questions", kind: "query", doc: "A form's questions in order: id, name, type, required, hidden, help, select options, whether it has logic. `full: true` gives OpnForm's complete definition of each.", args: `{ ${FORM}, full?: boolean }`,
    run: async (c, a) => {
      const f = obj(await get(c, `/open/forms/${await formId(c, need(a, "form"))}`));
      return { form: f.title, questions: questionsOf(f).map(q => question(q, a.full === true)), removed: a.full === true ? f.removed_properties ?? [] : undefined };
    } },
  { name: "submissions", kind: "query", doc: "A form's answers, newest first. Each row's `data` is keyed by question id; file, voice and video answers are [{ file_url, file_name }], links OpnForm signs for 10 minutes. Use form_questions for the id → question names.", args: `{ ${FORM}, search?: text in any answer, status?: all|completed|partial, page?: 1, per_page?: 1-100 (default 50) }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form"));
      const status = a.status === undefined ? undefined : enumOf(a.status, "status", ["all", "completed", "partial"] as const);
      const r = obj(await get(c, `/open/forms/${id}/submissions`, { search: a.search, status, page: optInt(a.page, "page", 10_000), per_page: optInt(a.per_page, "per_page", 100) ?? 50 }));
      return { submissions: r.data ?? [], total: obj(r.meta).total, page: obj(r.meta).current_page ?? 1, pages: obj(r.meta).last_page ?? 1 };
    } },
  { name: "submission", kind: "query", doc: "One answer in full, with fresh 10-minute links for its files, voice and video recordings.", args: `{ ${FORM}, submission: the submission's id }`,
    run: async (c, a) => obj(await get(c, `/open/forms/${await formId(c, need(a, "form"))}/submissions/${posInt(need(a, "submission"), "submission")}`)).data ?? null },
  { name: "submissions_export", kind: "query", doc: "A form's answers as CSV text (what Export does in the app), all or the picked ones, limited to 200,000 characters. A big form answers with a job: ask export_status for its link.", args: `{ ${FORM}, columns?: question ids to include (all when left out), submissionIds?: [ids], format?: csv (default) }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form"));
      const f = obj(await get(c, `/open/forms/${id}`));
      const ids = Array.isArray(a.columns) && a.columns.length ? a.columns.map(String) : [...questionsOf(f).map(q => String(q.id)), "created_at", "status"];
      const r = await send(c, "POST", `/open/forms/${id}/submissions/export`, {
        format: "csv", columns: Object.fromEntries(ids.map(k => [k, true])),
        ...(Array.isArray(a.submissionIds) && a.submissionIds.length ? { submissionIds: a.submissionIds.map(n => posInt(n, "submissionIds")) } : {}),
      });
      const j = obj(r.json);
      return j.job_id ? { job: j.job_id, async: true, note: "Large export: ask export_status with this job." } : { csv: clip(r.text) };
    } },
  { name: "export_status", kind: "query", doc: "Where a large export stands, and its download link when ready.", args: `{ ${FORM}, job: the job id submissions_export gave }`,
    run: async (c, a) => get(c, `/open/forms/${await formId(c, need(a, "form"))}/submissions/export/status/${encodeURIComponent(String(need(a, "job")))}`) },
  { name: "form_stats", kind: "query", doc: "Views, submissions and partial submissions per day for a form, at most 3 months.", args: `{ ${FORM}, date_from: YYYY-MM-DD, date_to: YYYY-MM-DD }`,
    run: async (c, a) => {
      const f = obj(await get(c, `/open/forms/${await formId(c, need(a, "form"))}`));
      return get(c, `/open/workspaces/${f.workspace_id}/form-stats/${f.id}`, { date_from: need(a, "date_from"), date_to: need(a, "date_to") });
    } },
  { name: "form_stats_details", kind: "query", doc: "A form's totals: views, submissions, average completion time and where respondents came from (browsers, devices, countries).", args: `{ ${FORM} }`,
    run: async (c, a) => {
      const f = obj(await get(c, `/open/forms/${await formId(c, need(a, "form"))}`));
      return get(c, `/open/workspaces/${f.workspace_id}/form-stats-details/${f.id}`);
    } },
  { name: "form_summary", kind: "query", doc: "The summary view of a form's answers: per question, how people answered.", args: `{ ${FORM} }`,
    run: async (c, a) => {
      const f = obj(await get(c, `/open/forms/${await formId(c, need(a, "form"))}`));
      return get(c, `/open/workspaces/${f.workspace_id}/form-summary/${f.id}`);
    } },
  { name: "integrations", kind: "query", doc: "A form's integrations (Slack, webhook, email, Send to Hiring…): kind, status and settings, with keys, tokens and webhook addresses hidden.", args: `{ ${FORM} }`,
    run: async (c, a) => {
      const r = (await get(c, `/open/forms/${await formId(c, need(a, "form"))}/integrations`)) as unknown;
      const rows = Array.isArray(r) ? r : Array.isArray(obj(r).data) ? (obj(r).data as unknown[]) : [];
      return rows.map(i => obj(i)).map(i => ({ id: i.id, integration_id: i.integration_id, status: i.status, logic: i.logic, data: redact(i.data) }));
    } },
  { name: "form_versions", kind: "query", doc: "A form's edit history: who changed what, when (the last 50 changes).", args: `{ ${FORM} }`,
    run: async (c, a) => {
      const r = obj(await get(c, `/versions/form/${await formId(c, need(a, "form"))}`));
      return r.data ?? r;
    } },
  { name: "pdf_templates", kind: "query", doc: "A form's PDF templates (what 'download as PDF' fills in).", args: `{ ${FORM} }`,
    run: async (c, a) => {
      const r = obj(await get(c, `/open/forms/${await formId(c, need(a, "form"))}/pdf-templates`));
      return r.data ?? r;
    } },

  // ---- changes
  { name: "form_create", kind: "mutation", doc: "Make a form (a draft unless `visibility` says otherwise) in a workspace. `questions` are the blocks; see question_add for their shape. Anything else in `settings` is a form setting as form returns it.", args: "{ title, workspace?: id or name, visibility?: draft|public|closed, description?, questions?: [{ name, type, required?, ... }], settings?: {...} }",
    run: async (c, a) => {
      const w = await workspaceOf(c, a.workspace);
      const body: Args = {
        ...FORM_DEFAULTS, ...obj(a.settings), title: String(need(a, "title")).slice(0, 255), workspace_id: w.id,
        ...(a.description ? { description: a.description } : {}), ...(a.visibility ? { visibility: enumOf(a.visibility, "visibility", ["draft", "public", "closed"] as const) } : {}),
        properties: (Array.isArray(a.questions) ? a.questions : []).map(q => normalizeQuestion(obj(q))),
      };
      const r = obj((await send(c, "POST", "/open/forms", body)).json);
      return { message: r.message ?? "Form created.", form: shapeForm(r.form) };
    } },
  { name: "form_update", kind: "mutation", doc: "Change a form's settings (title, description, visibility draft|public|closed, closes_at, submit button text, submitted_text, redirect_url, theme, color…): `changes` are the fields to set, the rest stays as it is. Questions have their own functions (question_add, question_update…).", args: `{ ${FORM}, changes: { field: value, ... } }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form")), changes = obj(need(a, "changes"));
      for (const k of ["id", "workspace_id", "workspace", "submissions_count", "views_count"]) delete changes[k];
      return saveForm(c, id, { ...(await editable(c, id)), ...changes });
    } },
  { name: "form_duplicate", kind: "mutation", doc: "Copy a form (questions and settings, no answers) as \"Copy of …\".", args: `{ ${FORM} }`,
    run: async (c, a) => {
      const r = obj((await send(c, "POST", `/open/forms/${await formId(c, need(a, "form"))}/duplicate`)).json);
      return { message: r.message, form: shapeForm(r.new_form) };
    } },
  { name: "form_delete", kind: "mutation", doc: "Delete a form and its answers (as the Delete button does).", args: `{ ${FORM} }`,
    run: async (c, a) => ({ message: obj((await send(c, "DELETE", `/open/forms/${await formId(c, need(a, "form"))}`)).json).message ?? "Form was deleted." }) },
  { name: "form_regenerate_link", kind: "mutation", doc: "Give a form a new share link: option `slug` (a new readable one), `uuid` (a random one) or `custom` with `slug` (the text you want). The old link stops working.", args: `{ ${FORM}, option: slug|uuid|custom, slug?: for custom }`,
    run: async (c, a) => {
      const option = enumOf(a.option, "option", ["slug", "uuid", "custom"] as const);
      const r = obj((await send(c, "PUT", `/open/forms/${await formId(c, need(a, "form"))}/regenerate-link/${option}`, option === "custom" ? { slug: need(a, "slug") } : {})).json);
      return { message: r.message, form: shapeForm(r.form) };
    } },
  { name: "question_add", kind: "mutation", doc: "Add a question to a form. `question`: { name (the label), type (text, rich_text, email, phone_number, url, number, date, select, multi_select, checkbox, radio, rating, scale, slider, matrix, files, audio_recording, video_recording, signature, toggle_switch, nf-text, nf-page-break, nf-divider…), required?, help?, hidden?, options?: [names] for select/multi_select, any other OpnForm block field }. Added at `position` (1 = first) or at the end.", args: `{ ${FORM}, question: {...}, position?: 1-based }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form")), form = await editable(c, id), q = normalizeQuestion(obj(need(a, "question")));
      if (!q.name || !q.type) throw new McpError("question needs a name and a type.", 400);
      const list = questionsOf(form), at = Math.min(optInt(a.position, "position", 10_000) ?? list.length + 1, list.length + 1) - 1;
      list.splice(at, 0, q);
      return { question_id: q.id, ...(await saveForm(c, id, { ...form, properties: list })) };
    } },
  { name: "question_update", kind: "mutation", doc: "Change one question: `changes` are the fields to set (name, required, hidden, help, placeholder, options: [names] for selects…), the rest stays.", args: `{ ${FORM}, question: question id, changes: {...} }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form")), form = await editable(c, id), qid = String(need(a, "question")), list = questionsOf(form);
      const i = list.findIndex(q => String(q.id) === qid);
      if (i < 0) throw new McpError(`No question ${qid} in this form (form_questions lists them).`, 404);
      const changes = obj(need(a, "changes"));
      delete changes.id;
      list[i] = normalizeQuestion(changes, list[i]);
      return saveForm(c, id, { ...form, properties: list });
    } },
  { name: "question_remove", kind: "mutation", doc: "Remove a question from a form. Its earlier answers stay in the submissions.", args: `{ ${FORM}, question: question id }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form")), form = await editable(c, id), qid = String(need(a, "question")), list = questionsOf(form);
      if (!list.some(q => String(q.id) === qid)) throw new McpError(`No question ${qid} in this form (form_questions lists them).`, 404);
      return saveForm(c, id, { ...form, properties: list.filter(q => String(q.id) !== qid) });
    } },
  { name: "question_move", kind: "mutation", doc: "Move a question to another place in the form (1 = first).", args: `{ ${FORM}, question: question id, position: 1-based }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form")), form = await editable(c, id), qid = String(need(a, "question")), list = questionsOf(form);
      const i = list.findIndex(q => String(q.id) === qid);
      if (i < 0) throw new McpError(`No question ${qid} in this form (form_questions lists them).`, 404);
      const [q] = list.splice(i, 1);
      list.splice(Math.min(posInt(need(a, "position"), "position"), list.length + 1) - 1, 0, q!);
      return saveForm(c, id, { ...form, properties: list });
    } },
  { name: "submission_update", kind: "mutation", doc: "Edit an answer, as Edit in the submissions table does: `data` holds the question ids to change with their new values.", args: `{ ${FORM}, submission: id, data: { <question id>: value, ... } }`,
    run: async (c, a) => {
      const id = await formId(c, need(a, "form")), sid = posInt(need(a, "submission"), "submission");
      const old = obj(obj(await get(c, `/open/forms/${id}/submissions/${sid}`)).data);
      const f = obj(await get(c, `/open/forms/${id}`));
      // The app sends the whole row on an edit; files, voice and video stay as they were (their signed links aren't answers).
      const keep: Args = {};
      for (const q of questionsOf(f)) if (String(q.id) in old && !FILE_TYPES.has(String(q.type))) keep[String(q.id)] = old[String(q.id)];
      const r = obj((await send(c, "PUT", `/open/forms/${id}/submissions/${sid}`, { ...keep, ...obj(need(a, "data")) })).json);
      return { message: r.message ?? "Record successfully updated.", submission: r.data };
    } },
  { name: "submission_delete", kind: "mutation", doc: "Delete one answer.", args: `{ ${FORM}, submission: id }`,
    run: async (c, a) => ({ message: obj((await send(c, "DELETE", `/open/forms/${await formId(c, need(a, "form"))}/submissions/${posInt(need(a, "submission"), "submission")}`)).json).message ?? "Record successfully removed." }) },
  { name: "submissions_delete", kind: "mutation", doc: "Delete several answers at once.", args: `{ ${FORM}, submissions: [ids] }`,
    run: async (c, a) => {
      const ids = Array.isArray(a.submissions) ? a.submissions.map(n => posInt(n, "submissions")) : [];
      if (!ids.length) throw new McpError("submissions must list at least one id.", 400);
      return { message: obj((await send(c, "POST", `/open/forms/${await formId(c, need(a, "form"))}/submissions/multi`, { submissionIds: ids })).json).message ?? "Records successfully removed." };
    } },
];

const BY_NAME = new Map(defs.map(d => [d.name, d]));

/** Every function, without the code (the same for everyone: what a person may *change* is decided by OpnForm's own roles). */
export const listFns = (): AppFn[] => defs.map(({ name, kind, doc, args }) => ({ name, kind, doc, ...(args ? { args } : {}) }));

const refusal = (error: string, status: number): Answer => ({ error, status });

/** `functions(email)`: nothing for a person HQ doesn't let into Forms. */
export async function functionsFor(deps: McpDeps, email: string): Promise<AppFn[]> {
  const e = lc(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return [];
  return (await deps.allowed(e).catch(() => false)) ? listFns() : [];
}

/** `call(...)`: HQ's gate first, then read-only unless `write`, then OpnForm's API as the person. */
export async function callFn(deps: McpDeps, emailIn: string, fn: string, args: unknown, opts: { write: boolean; via: string }): Promise<Answer> {
  const email = lc(emailIn);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !(await deps.allowed(email).catch(() => false)))
    return refusal(`${email || "This person"} has no Forms access.`, 403);
  const def = BY_NAME.get(String(fn));
  if (!def) return refusal(`Unknown function ${String(fn)}. Use app_functions.`, 404);
  if (def.kind !== "query" && !opts?.write) return refusal(`${def.name} is a ${def.kind}; this connection is read only.`, 403);
  try {
    const c: Ctx = { deps, email, token: await session(deps, email) };
    return { value: (await def.run(c, obj(args))) ?? null };
  } catch (e) {
    if (e instanceof McpError) return refusal(e.message, e.status);
    console.error("[hq-mcp]", def.name, e instanceof Error ? e.message.slice(0, 200) : "error");
    return refusal("Something went wrong in Forms.", 500);
  }
}
