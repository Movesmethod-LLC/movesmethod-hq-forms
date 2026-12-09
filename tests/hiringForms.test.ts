import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { askApp, hiringFormsSigned } from "../src/hiringForms";
import { embedScript } from "../src/embed";

const form = { id: 3, slug: "closer-x1", title: "Closer", url: "https://f/forms/closer-x1", visibility: "public", responses: 2, createdBy: "Sally", createdAt: null };

describe("askApp", () => {
  test("signs like the app (PHP hash_hmac in patches/0008 HiringFormsController)", async () => {
    const b = { action: "link", email: "sally@movesmethod.com", job_id: "20", form_id: "3", at: 1700000000000 };
    const php = createHmac("sha256", "s").update("hiring-forms\nlink\nsally@movesmethod.com\n20\n3\n1700000000000").digest("hex");
    expect(await hiringFormsSigned("s", b)).toBe(php);
  });
  test("sends the signed body and returns the job's forms", async () => {
    let seen: Request | null = null;
    const out = await askApp("s", async r => { seen = r; return Response.json({ forms: [form] }); }, { action: "link", jobId: 20, formId: 3, email: "Sally@MovesMethod.com", jobTitle: "Closer" });
    expect(out).toEqual({ forms: [form] });
    const body = await seen!.json();
    expect(body).toMatchObject({ action: "link", email: "sally@movesmethod.com", job_id: "20", form_id: "3", job_title: "Closer" });
    expect(seen!.headers.get("x-hq-signature")).toBe(await hiringFormsSigned("s", body));
  });
  test("unlink answers with an empty list; refusals keep their reason", async () => {
    expect(await askApp("s", async () => Response.json({ ok: true }), { action: "unlink", jobId: 20, formId: 3, email: "a@b.co" })).toEqual({ forms: [] });
    expect(await askApp("s", async () => Response.json({ error: "no_access" }, { status: 403 }), { action: "link", jobId: 20, formId: 3, email: "a@b.co" })).toEqual({ error: "no_access" });
    expect(await askApp("s", async () => new Response("down", { status: 502 }), { action: "list", jobId: 20 })).toEqual({ error: "app_502" });
  });
  test("never asks with a bad job, form or no email", async () => {
    const never = async () => { throw new Error("asked"); };
    expect(await askApp("s", never, { action: "list", jobId: 0 })).toEqual({ error: "bad_request" });
    expect(await askApp("s", never, { action: "link", jobId: 20, formId: 3 })).toEqual({ error: "bad_request" });
    expect(await askApp("s", never, { action: "link", jobId: 20, email: "a@b.co" })).toEqual({ error: "bad_request" });
  });
});

test("embed.js parses and names its origin", () => {
  const js = embedScript("https://forms.example");
  expect(() => new Function(js)).not.toThrow();
  expect(js).toContain('"https://forms.example"');
});
