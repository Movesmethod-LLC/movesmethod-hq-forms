/* Login CSRF guard for HQ's sign-in (HQ's docs/access.md "bind"): before every trip to HQ's /api/auth/sso the browser gets a
   random nonce in a __Host- cookie and HQ gets its SHA-256 as `bind`; HQ hands the hash back with the ticket. The callback
   goes on only when this browser holds the nonce whose hash HQ returned, so a ticket minted for someone else (and sent to
   this browser) is refused. A ticket with no bind is refused too. */

const NONCE = "__Host-forms_sso";
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const sha256hex = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const sameText = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

/** 302 to HQ's sign-in with bind=sha256(nonce); the nonce rides in a cookie for 10 minutes (covers HQ's email-code sign-in). */
export async function startSignIn(hqSignInUrl: string, extraCookies: string[] = []): Promise<Response> {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const h = new Headers({ location: `${hqSignInUrl}&bind=${await sha256hex(nonce)}`, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  h.append("set-cookie", `${NONCE}=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
  for (const c of extraCookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
}

/** The callback's check: exactly one nonce cookie, and HQ's ticket carries its hash. */
export async function bound(req: Request, bind: unknown): Promise<boolean> {
  const v = (req.headers.get("cookie") ?? "").split(/;\s*/).filter(c => c.startsWith(`${NONCE}=`)).map(c => c.slice(NONCE.length + 1));
  return v.length === 1 && /^[0-9a-f]{64}$/.test(v[0]!) && typeof bind === "string" && sameText(await sha256hex(v[0]!), bind);
}

export const clearNonce = `${NONCE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
