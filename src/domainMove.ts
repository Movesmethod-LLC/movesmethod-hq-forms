/* movesmethodtest.com → movesmethodhq.com (Brahim 2026-12-09, HQ docs/domain-move.md). Both hosts serve Forms; on the
   old one, a top-level page load (someone opening a form link they were sent, or the app) moves to the same path and
   query on the new one. Never moved, so embeds and machines keep working on the old host: iframes (forms embedded on
   our sites, the editor overlay, a page framed by the old HQ), other methods, fetch/XHR, the API and uploads, the
   sign-in callback, embed.js, Nuxt's and static files, /mcp, /.well-known. */
export const OLD_ORIGIN = "https://forms.movesmethodtest.com";
/** HQ on both hosts: it frames the app's team pages and hears their forms:ready. */
export const HQ_ORIGINS = ["https://movesmethodhq.com", "https://hq.movesmethodtest.com"] as const;

const KEPT = /^\/(api|open|local|auth|_moves|_nuxt|_i18n|__nuxt_island|_fonts|_boot\.log|oauth|mcp|\.well-known)(\/|$)/;

/** The 302 to the new host for a page load on the old host, else null. */
export function movedHost(req: Request, newOrigin: string, oldOrigin = OLD_ORIGIN): Response | null {
  const url = new URL(req.url);
  if (url.origin !== oldOrigin || url.origin === newOrigin || (req.method !== "GET" && req.method !== "HEAD")) return null;
  const dest = req.headers.get("sec-fetch-dest");
  if (dest ? dest !== "document" : !(req.headers.get("accept") ?? "").includes("text/html")) return null;
  if (KEPT.test(url.pathname) || /\.[a-z0-9]+$/i.test(url.pathname)) return null;
  return new Response(null, { status: 302, headers: { location: newOrigin + url.pathname + url.search, "cache-control": "no-store" } });
}

/** Origins this Worker answers on: the app's own (WEB_ORIGIN, the new host) and the old one. Anything else (workers.dev)
    is sent to WEB_ORIGIN. */
export const servedOrigin = (origin: string, webOrigin: string) => origin === webOrigin || origin === OLD_ORIGIN;
