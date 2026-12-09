/* "Send to Hiring" (patches/0007): a form's answers become a candidate on a Hiring job. The app's integration
   (MovesHiringIntegration) posts each submission to http://hq.internal/hiring/applicant from inside the container; the
   Worker hands it to Hiring over the HIRING binding (movesmethod-hq-ats FormsHiringRpc), acting as the form's owner.
   The integration's settings list that person's jobs from GET /_moves/hiring/jobs (team pages only, the HQ pass).
   More HQ apps plug in the same way: a binding, a route for their choices, a path on hq.internal. */

export interface FormsApplicant {
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  form: string;
  answers: { question: string; answer: string }[];
}

export interface HiringRpc {
  jobs(email: string): Promise<{ jobs: { id: number; title: string; status: string }[] } | { error: string }>;
  addApplicant(email: string, jobId: number, a: FormsApplicant): Promise<{ candidateId: number; already: boolean } | { error: string }>;
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** The container's request, checked: who it acts for, which job, and the applicant. */
export function parseApplicant(raw: unknown): { owner: string; jobId: number; applicant: FormsApplicant } | null {
  const b = raw as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return null;
  const owner = str(b.owner, 254).toLowerCase(), jobId = Number(b.jobId), a = (b.applicant ?? {}) as Record<string, unknown>;
  const email = str(a.email, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner) || !Number.isInteger(jobId) || jobId <= 0 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  const answers = (Array.isArray(a.answers) ? a.answers : []).slice(0, 200)
    .map(x => ({ question: str((x as { question?: unknown }).question, 500), answer: str((x as { answer?: unknown }).answer, 5000) }))
    .filter(x => x.question);
  return { owner, jobId, applicant: { firstName: str(a.firstName, 100), lastName: str(a.lastName, 100), email, phone: str(a.phone, 50) || undefined, form: str(a.form, 200), answers } };
}

/** http://hq.internal/* from the container. */
export async function fromContainer(req: Request, hiring: HiringRpc | undefined): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (req.method !== "POST" || path !== "/hiring/applicant") return Response.json({ error: "not_found" }, { status: 404 });
  if (!hiring) return Response.json({ error: "not_set_up" }, { status: 503 });
  const p = parseApplicant(await req.json().catch(() => null));
  if (!p) return Response.json({ error: "bad_request" }, { status: 400 });
  const r = await hiring.addApplicant(p.owner, p.jobId, p.applicant);
  return Response.json(r, { status: "error" in r ? (r.error === "no_access" ? 403 : 502) : 200 });
}

/** GET /_moves/hiring/jobs for the signed-in person (the integration's job picker). */
export async function jobsRoute(who: string, hiring: HiringRpc | undefined): Promise<Response> {
  if (!hiring) return Response.json({ error: "not_set_up" }, { status: 503 });
  if (!who) return Response.json({ error: "no_access" }, { status: 401 });
  const r = await hiring.jobs(who);
  return Response.json(r, { status: "error" in r ? (r.error === "no_access" ? 403 : 502) : 200, headers: { "cache-control": "no-store" } });
}
