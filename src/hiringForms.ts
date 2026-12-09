/* A Hiring job's forms (patches/0008), for Moves HQ Hiring (movesmethod-hq-ats): its Worker calls HiringFormsRpc over a
   service binding; this asks the app from inside the container (POST /api/moves/hiring-forms), signed with
   HQ_SESSION_SECRET over "hiring-forms\n<action>\n<email>\n<job_id>\n<form_id>\n<at>" like HQ's sign-in. */
import { hmacHex } from "./hq";

export type HiringForm = { id: number; slug: string; title: string; url: string; visibility: string; responses: number; createdBy: string | null; createdAt: string | null };
export type FormsAnswer = { forms: HiringForm[] } | { error: string };
type Ask = { action: "list" | "link" | "unlink"; jobId: number; email?: string; formId?: number; jobTitle?: string };

export const hiringFormsSigned = (secret: string, b: { action: string; email: string; job_id: string; form_id: string; at: number }) =>
  hmacHex(secret, `hiring-forms\n${b.action}\n${b.email}\n${b.job_id}\n${b.form_id}\n${b.at}`);

export async function askApp(secret: string, call: (req: Request) => Promise<Response>, a: Ask): Promise<FormsAnswer> {
  if (!Number.isInteger(a.jobId) || a.jobId <= 0 || (a.action !== "list" && !(Number.isInteger(a.formId) && a.formId! > 0 && a.email)))
    return { error: "bad_request" };
  const body = { action: a.action, email: (a.email ?? "").toLowerCase(), job_id: String(a.jobId), form_id: a.formId ? String(a.formId) : "", job_title: (a.jobTitle ?? "").slice(0, 200), at: Date.now() };
  const res = await call(new Request("http://container/api/moves/hiring-forms", {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", accept: "application/json", "x-hq-signature": await hiringFormsSigned(secret, body) },
  }));
  const out = await res.json<FormsAnswer & { ok?: boolean }>().catch(() => null);
  if (!res.ok || !out) return { error: (out && "error" in out && out.error) || `app_${res.status}` };
  return "forms" in out ? out : { forms: [] };
}
