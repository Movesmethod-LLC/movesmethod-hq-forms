import { beforeEach, describe, expect, test } from "bun:test";
import { callFn, forgetSessions, functionsFor, listFns, type McpDeps } from "../src/mcp";

type Seen = { method: string; path: string; auth: string; body: unknown };
const W = { id: 1, name: "Moves Method", is_admin: false, is_readonly: false };
const FORM = {
  id: 7, slug: "closer-x1", title: "Closer", workspace_id: 1, password: "hunter2", has_password: true, visibility: "public", cleanings: {},
  workspace: { id: 1, name: "Moves Method", settings: { email_settings: { smtp_password: "x" } } },
  properties: [
    { id: "q1", name: "Name", type: "text", required: true, hidden: false },
    { id: "q2", name: "Pick", type: "select", required: false, hidden: false, select: { options: [{ id: "a", name: "A" }, { id: "b", name: "B" }] } },
    { id: "q3", name: "Voice", type: "audio_recording", required: false, hidden: false },
  ],
};

/** A fake OpnForm: records each call and answers from `routes` ("GET /path"). */
function fake(routes: Record<string, (b: unknown, url: URL) => Response | unknown>, opts: { allowed?: string[]; token?: (email: string) => string | null } = {}) {
  const seen: Seen[] = [];
  const deps: McpDeps = {
    allowed: async e => (opts.allowed ?? ["sally@movesmethod.com"]).includes(e),
    token: async e => (opts.token ? opts.token(e) : `jwt-${e}`),
    app: async req => {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "DELETE" ? undefined : await req.json().catch(() => null);
      seen.push({ method: req.method, path: url.pathname.replace(/^\/api/, "") + url.search, auth: req.headers.get("authorization") ?? "", body });
      const h = routes[`${req.method} ${url.pathname.replace(/^\/api/, "")}`];
      if (!h) return Response.json({ message: "No route" }, { status: 404 });
      const out = h(body, url);
      return out instanceof Response ? out : Response.json(out);
    },
  };
  return { deps, seen };
}
const read = { write: false, via: "claude" }, write = { write: true, via: "viktor" };
const SALLY = "Sally@MovesMethod.com";
beforeEach(forgetSessions);

describe("access", () => {
  test("a person HQ doesn't let into Forms gets 403 and nothing is asked", async () => {
    const { deps, seen } = fake({});
    expect(await callFn(deps, "x@movesmethod.com", "forms", {}, read)).toEqual({ error: "x@movesmethod.com has no Forms access.", status: 403 });
    expect(await functionsFor(deps, "x@movesmethod.com")).toEqual([]);
    expect(await callFn(deps, "not an email", "forms", {}, read)).toMatchObject({ status: 403 });
    expect(seen).toEqual([]);
  });
  test("a person with access sees every function", async () => {
    const { deps } = fake({});
    const fns = await functionsFor(deps, SALLY);
    expect(fns.length).toBe(listFns().length);
    expect(fns.length).toBeGreaterThan(20);
    for (const f of fns) expect(f.doc.length).toBeGreaterThan(10);
    expect(fns.filter(f => f.kind === "query").map(f => f.name)).toContain("submissions");
    expect(fns.filter(f => f.kind !== "query").map(f => f.name)).toEqual(expect.arrayContaining(["form_update", "question_add", "submission_delete", "form_delete"]));
  });
  test("a read-only connection can't change anything (before any call to Forms)", async () => {
    const { deps, seen } = fake({});
    for (const f of listFns().filter(f => f.kind !== "query")) {
      const r = await callFn(deps, SALLY, f.name, { form: 7 }, read);
      expect(r).toEqual({ error: `${f.name} is a ${f.kind}; this connection is read only.`, status: 403 });
    }
    expect(seen).toEqual([]);
  });
  test("unknown function: 404", async () => {
    expect(await callFn(fake({}).deps, SALLY, "drop_database", {}, write)).toMatchObject({ status: 404 });
  });
  test("a blocked OpnForm account is refused with a reason", async () => {
    const { deps, seen } = fake({}, { token: () => null });
    expect(await callFn(deps, SALLY, "forms", {}, read)).toMatchObject({ status: 403, error: expect.stringContaining("blocked") });
    expect(seen).toEqual([]);
  });
});

describe("reads, as the person", () => {
  test("every call carries the person's own token; forms lists their workspace", async () => {
    const { deps, seen } = fake({
      "GET /open/workspaces": () => [W],
      "GET /open/workspaces/1/forms": () => ({ data: [{ id: 7, slug: "closer-x1", title: "Closer" }], meta: { total: 1, current_page: 1 } }),
    });
    const r = await callFn(deps, SALLY, "forms", {}, read);
    expect(r).toEqual({ value: { workspace: "Moves Method", forms: [{ id: 7, slug: "closer-x1", title: "Closer" }], total: 1, page: 1 } });
    expect(seen.every(s => s.auth === "Bearer jwt-sally@movesmethod.com")).toBe(true);
    expect(seen[1]!.path).toBe("/open/workspaces/1/forms?per_page=25&page=1");
  });
  test("forms pages the matches across OpnForm pages and keeps the full match count", async () => {
    const rows = Array.from({ length: 99 }, (_, i) => ({ id: i + 1, title: "Other" }));
    rows[0]!.title = "Survey";
    rows[49]!.title = "Survey signup";
    const bySlug = { id: 100, slug: "new-survey" }, byTag = { id: 101, tags: ["SURVEY"] };
    const last = { id: 103, title: "Survey results" };
    const { deps } = fake({
      "GET /open/workspaces": () => [W],
      "GET /open/workspaces/1/forms": (_, url) => ({
        data: url.searchParams.get("page") === "1" ? [...rows, bySlug] : [byTag, { id: 102, title: "Other" }, last],
      }),
    });
    const search = (page?: number) => callFn(deps, SALLY, "forms", { search: "survey", per_page: 2, page }, read);
    expect(await search(2)).toEqual({ value: { workspace: W.name, forms: [bySlug, byTag], total: 5, page: 2 } });
    expect(await search()).toEqual({ value: { workspace: W.name, forms: [rows[0], rows[49]], total: 5, page: 1 } });
    expect(await search(3)).toEqual({ value: { workspace: W.name, forms: [last], total: 5, page: 3 } });
    expect(await search(4)).toEqual({ value: { workspace: W.name, forms: [], total: 5, page: 4 } });
    expect(await search(0)).toMatchObject({ status: 400 });
  });
  test("a form never carries the respondents' password or the workspace's settings", async () => {
    const { deps } = fake({ "GET /open/forms/7": () => FORM });
    const r = (await callFn(deps, SALLY, "form", { form: 7 }, read)) as { value: Record<string, unknown> };
    expect(r.value.password).toBeUndefined();
    expect(r.value.has_password).toBe(true);
    expect(r.value.workspace).toEqual({ id: 1, name: "Moves Method" });
    expect(JSON.stringify(r)).not.toContain("hunter2");
    expect(JSON.stringify(r)).not.toContain("smtp_password");
  });
  test("a form is found by its slug, or by its link", async () => {
    const { deps, seen } = fake({
      "GET /open/workspaces": () => [W],
      "GET /open/workspaces/1/forms": () => ({ data: [{ id: 3, slug: "other" }, { id: 7, slug: "closer-x1" }] }),
      "GET /open/forms/7": () => FORM,
    });
    expect(await callFn(deps, SALLY, "form_questions", { form: "closer-x1" }, read)).toMatchObject({ value: { form: "Closer" } });
    expect(await callFn(deps, SALLY, "form_questions", { form: "https://forms.movesmethodhq.com/forms/closer-x1" }, read)).toMatchObject({ value: { form: "Closer" } });
    expect(seen.some(s => s.path === "/open/forms/7")).toBe(true);
    expect(await callFn(deps, SALLY, "form_questions", { form: "nope" }, read)).toMatchObject({ status: 404 });
  });
  test("questions are short, with select options and recordings", async () => {
    const { deps } = fake({ "GET /open/forms/7": () => FORM });
    const r = (await callFn(deps, SALLY, "form_questions", { form: 7 }, read)) as { value: { questions: Record<string, unknown>[] } };
    expect(r.value.questions).toEqual([
      { id: "q1", name: "Name", type: "text", required: true, hidden: false },
      { id: "q2", name: "Pick", type: "select", required: false, hidden: false, options: ["A", "B"] },
      { id: "q3", name: "Voice", type: "audio_recording", required: false, hidden: false },
    ]);
  });
  test("submissions keep their file, voice and video links", async () => {
    const link = { file_url: "https://forms.movesmethodhq.com/api/open/forms/7/submissions/file/abc?signature=s", file_name: "a.webm" };
    const { deps, seen } = fake({ "GET /open/forms/7/submissions": () => ({ data: [{ id: 5, data: { q3: [link] } }], meta: { total: 1, current_page: 1, last_page: 1 } }) });
    const r = await callFn(deps, SALLY, "submissions", { form: 7, search: "bob", status: "completed", per_page: 500 }, read);
    expect(r).toEqual({ value: { submissions: [{ id: 5, data: { q3: [link] } }], total: 1, page: 1, pages: 1 } });
    expect(seen[0]!.path).toBe("/open/forms/7/submissions?search=bob&status=completed&per_page=100");
    expect(await callFn(deps, SALLY, "submissions", { form: 7, status: "weird" }, read)).toMatchObject({ status: 400 });
  });
  test("integrations hide keys, tokens and webhook addresses", async () => {
    const { deps } = fake({ "GET /open/forms/7/integrations": () => ({ data: [{ id: 1, integration_id: "slack", status: "active", data: { channel: "#x", webhook_url: "https://hooks.slack.com/T/B/secret", api_key: "k", nested: { auth_token: "t", name: "n" } } }] }) });
    const r = JSON.stringify(await callFn(deps, SALLY, "integrations", { form: 7 }, read));
    expect(r).toContain("#x");
    expect(r).not.toContain("hooks.slack.com");
    expect(r).not.toContain('"k"');
    expect(r).not.toContain('"t"');
    expect(r).toContain("(hidden)");
  });
  test("a CSV export comes back as text; a big one as a job", async () => {
    const { deps, seen } = fake({
      "GET /open/forms/7": () => FORM,
      "POST /open/forms/7/submissions/export": b => ((b as { columns: object }).columns && Object.keys((b as { columns: object }).columns).length === 5 ? new Response("Name,Pick\nBob,A\n") : { job_id: "j1" }),
    });
    expect(await callFn(deps, SALLY, "submissions_export", { form: 7 }, read)).toEqual({ value: { csv: "Name,Pick\nBob,A\n" } });
    expect(seen.at(-1)!.body).toMatchObject({ format: "csv", columns: { q1: true, q3: true, created_at: true, status: true } });
    expect(await callFn(deps, SALLY, "submissions_export", { form: 7, columns: ["q1"] }, read)).toEqual({ value: { job: "j1", async: true, note: expect.any(String) } });
  });
});

describe("OpnForm's own rules reach the agent as text", () => {
  test("a read-only workspace member's change is refused by OpnForm (403)", async () => {
    const { deps } = fake({ "GET /open/forms/7": () => FORM, "PUT /open/forms/7": () => Response.json({ message: "This action is unauthorized." }, { status: 403 }) });
    expect(await callFn(deps, SALLY, "form_update", { form: 7, changes: { title: "X" } }, write)).toEqual({ error: "Forms says no: This action is unauthorized.", status: 403 });
  });
  test("a form of another workspace is not found (404), validation says why (422), a crash is plain text", async () => {
    const f = fake({ "GET /open/forms/9": () => Response.json({ message: "No query results" }, { status: 404 }) });
    expect(await callFn(f.deps, SALLY, "form", { form: 9 }, read)).toMatchObject({ status: 404 });
    const v = fake({ "GET /open/forms/7": () => FORM, "PUT /open/forms/7": () => Response.json({ message: "Invalid.", errors: { title: ["The title field is required."] } }, { status: 422 }) });
    expect(await callFn(v.deps, SALLY, "form_update", { form: 7, changes: { title: "" } }, write)).toEqual({ error: "Invalid. The title field is required.", status: 422 });
    const boom = fake({ "GET /open/forms/7": () => new Response("<html>Trace at /var/www/secret.php</html>", { status: 500 }) });
    expect(await callFn(boom.deps, SALLY, "form", { form: 7 }, read)).toEqual({ error: "Something went wrong in Forms.", status: 502 });
  });
  test("an expired session is renewed once", async () => {
    let n = 0, tokens = 0;
    const { deps, seen } = fake({ "GET /user": () => (++n === 1 ? Response.json({}, { status: 401 }) : { id: 1, name: "Sally", email: "sally@movesmethod.com" }), "GET /open/workspaces": () => [W] }, { token: () => `t${++tokens}` });
    expect(await callFn(deps, SALLY, "me", {}, read)).toMatchObject({ value: { email: "sally@movesmethod.com", workspaces: [{ id: 1, role: "user" }] } });
    expect(seen.slice(0, 2).map(s => s.auth)).toEqual(["Bearer t1", "Bearer t2"]);
  });
});

describe("changes", () => {
  test("form_update sends the whole form with the change, never the stored password", async () => {
    const { deps, seen } = fake({ "GET /open/forms/7": () => FORM, "PUT /open/forms/7": b => ({ message: "Form updated.", form: { ...FORM, ...(b as object) } }) });
    const r = (await callFn(deps, SALLY, "form_update", { form: 7, changes: { title: "New", id: 99, workspace_id: 5 } }, write)) as { value: { form: Record<string, unknown> } };
    const put = seen.find(s => s.method === "PUT")!.body as Record<string, unknown>;
    expect(put).toMatchObject({ title: "New", visibility: "public", id: 7, workspace_id: 1 });
    expect("password" in put).toBe(false);
    expect(put.properties).toHaveLength(3);
    expect(r.value.form.password).toBeUndefined();
  });
  test("question_add puts the question where asked, with select options from names", async () => {
    const { deps, seen } = fake({ "GET /open/forms/7": () => FORM, "PUT /open/forms/7": b => ({ message: "Form updated.", form: { ...FORM, ...(b as object) } }) });
    const r = (await callFn(deps, SALLY, "question_add", { form: 7, position: 1, question: { name: "Size", type: "select", options: ["S", "M"] } }, write)) as { value: { question_id: string } };
    const props = (seen.find(s => s.method === "PUT")!.body as { properties: { id: string; name: string; select?: unknown }[] }).properties;
    expect(props.map(p => p.name)).toEqual(["Size", "Name", "Pick", "Voice"]);
    expect(props[0]!.id).toBe(r.value.question_id);
    expect(props[0]!.select).toEqual({ options: [{ id: "S", name: "S" }, { id: "M", name: "M" }] });
    expect(await callFn(deps, SALLY, "question_add", { form: 7, question: { name: "X" } }, write)).toMatchObject({ status: 400 });
  });
  test("question_update, move and remove change only that question", async () => {
    const { deps, seen } = fake({ "GET /open/forms/7": () => FORM, "PUT /open/forms/7": b => ({ form: { ...FORM, ...(b as object) } }) });
    await callFn(deps, SALLY, "question_update", { form: 7, question: "q1", changes: { required: false, name: "Full name", id: "evil" } }, write);
    let props = (seen.at(-1)!.body as { properties: Record<string, unknown>[] }).properties;
    expect(props[0]).toMatchObject({ id: "q1", name: "Full name", required: false, type: "text" });
    await callFn(deps, SALLY, "question_move", { form: 7, question: "q3", position: 1 }, write);
    props = (seen.at(-1)!.body as { properties: Record<string, unknown>[] }).properties;
    expect(props.map(p => p.id)).toEqual(["q3", "q1", "q2"]);
    await callFn(deps, SALLY, "question_remove", { form: 7, question: "q2" }, write);
    props = (seen.at(-1)!.body as { properties: Record<string, unknown>[] }).properties;
    expect(props.map(p => p.id)).toEqual(["q1", "q3"]);
    expect(await callFn(deps, SALLY, "question_remove", { form: 7, question: "zzz" }, write)).toMatchObject({ status: 404 });
  });
  test("form_create fills in the editor's defaults in the person's workspace", async () => {
    const { deps, seen } = fake({ "GET /open/workspaces": () => [W], "POST /open/forms": b => ({ message: "Form created.", form: { id: 8, ...(b as object) } }) });
    const r = await callFn(deps, SALLY, "form_create", { title: "Quiz", questions: [{ name: "Q", type: "text" }] }, write);
    expect(r).toMatchObject({ value: { message: "Form created." } });
    const body = seen.find(s => s.method === "POST")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ title: "Quiz", workspace_id: 1, visibility: "draft", theme: "default", language: "en" });
    expect((body.properties as { id: string }[])[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
  });
  test("an answer is edited with the other answers kept and files left alone; deletes go to their routes", async () => {
    const { deps, seen } = fake({
      "GET /open/forms/7": () => FORM,
      "GET /open/forms/7/submissions/5": () => ({ data: { q1: "Bob", q2: "A", q3: [{ file_url: "u", file_name: "a.webm" }], status: "completed" } }),
      "PUT /open/forms/7/submissions/5": () => ({ message: "Record successfully updated.", data: { id: 5 } }),
      "DELETE /open/forms/7/submissions/5": () => ({ message: "Record successfully removed." }),
      "POST /open/forms/7/submissions/multi": () => ({ message: "Records successfully removed." }),
    });
    await callFn(deps, SALLY, "submission_update", { form: 7, submission: 5, data: { q2: "B" } }, write);
    expect(seen.find(s => s.method === "PUT")!.body).toEqual({ q1: "Bob", q2: "B" });
    expect(await callFn(deps, SALLY, "submission_delete", { form: 7, submission: 5 }, write)).toEqual({ value: { message: "Record successfully removed." } });
    expect(await callFn(deps, SALLY, "submissions_delete", { form: 7, submissions: [5, 6] }, write)).toMatchObject({ value: { message: expect.any(String) } });
    expect(seen.at(-1)!.body).toEqual({ submissionIds: [5, 6] });
    expect(await callFn(deps, SALLY, "submissions_delete", { form: 7, submissions: [] }, write)).toMatchObject({ status: 400 });
  });
});
