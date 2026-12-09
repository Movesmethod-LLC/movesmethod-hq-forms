import { describe, expect, test } from "bun:test";
import { fromContainer, type HiringRpc, jobsRoute, parseApplicant } from "../src/hiring";

const body = { owner: "Sally@MovesMethod.com", jobId: 20, applicant: { firstName: "Ana", lastName: "Ruiz", email: "ANA@x.com", form: "Closer", answers: [{ question: "Why?", answer: "Because" }, { question: "", answer: "dropped" }] } };
const post = (b: unknown) => new Request("http://hq.internal/hiring/applicant", { method: "POST", body: JSON.stringify(b) });
const rpc = (over: Partial<HiringRpc> = {}): HiringRpc & { calls: unknown[] } => {
  const calls: unknown[] = [];
  return { calls, jobs: async () => ({ jobs: [{ id: 20, title: "Closer", status: "open" }] }), addApplicant: async (...a) => (calls.push(a), { candidateId: 7, already: false }), ...over };
};

describe("parseApplicant", () => {
  test("lowercases emails, drops answers with no question", () => {
    const p = parseApplicant(body)!;
    expect(p.owner).toBe("sally@movesmethod.com");
    expect(p.applicant.email).toBe("ana@x.com");
    expect(p.applicant.answers).toEqual([{ question: "Why?", answer: "Because" }]);
  });
  test("refuses a bad owner, job or applicant email", () => {
    expect(parseApplicant({ ...body, owner: "nope" })).toBeNull();
    expect(parseApplicant({ ...body, jobId: "x" })).toBeNull();
    expect(parseApplicant({ ...body, jobId: 0 })).toBeNull();
    expect(parseApplicant({ ...body, applicant: { ...body.applicant, email: "" } })).toBeNull();
    expect(parseApplicant(null)).toBeNull();
  });
  test("caps answers and their length", () => {
    const answers = Array.from({ length: 300 }, (_, i) => ({ question: `Q${i}`, answer: "a".repeat(9000) }));
    const p = parseApplicant({ ...body, applicant: { ...body.applicant, answers } })!;
    expect(p.applicant.answers.length).toBe(200);
    expect(p.applicant.answers[0].answer.length).toBe(5000);
  });
});

describe("fromContainer", () => {
  test("adds the applicant as the form's owner", async () => {
    const h = rpc();
    const res = await fromContainer(post(body), h);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ candidateId: 7, already: false });
    expect((h.calls[0] as unknown[])[0]).toBe("sally@movesmethod.com");
  });
  test("statuses: bad request 400, not set up 503, no access 403, other errors 502, other paths 404", async () => {
    expect((await fromContainer(post({}), rpc())).status).toBe(400);
    expect((await fromContainer(post(body), undefined)).status).toBe(503);
    expect((await fromContainer(post(body), rpc({ addApplicant: async () => ({ error: "no_access" }) }))).status).toBe(403);
    expect((await fromContainer(post(body), rpc({ addApplicant: async () => ({ error: "ats_down" }) }))).status).toBe(502);
    expect((await fromContainer(new Request("http://hq.internal/other", { method: "POST" }), rpc())).status).toBe(404);
  });
});

describe("jobsRoute", () => {
  test("the signed-in person's jobs, never cached", async () => {
    const res = await jobsRoute("sally@movesmethod.com", rpc());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).jobs[0].title).toBe("Closer");
  });
  test("nobody signed in 401, no Hiring 403", async () => {
    expect((await jobsRoute("", rpc())).status).toBe(401);
    expect((await jobsRoute("x@y.com", rpc({ jobs: async () => ({ error: "no_access" }) }))).status).toBe(403);
  });
});
