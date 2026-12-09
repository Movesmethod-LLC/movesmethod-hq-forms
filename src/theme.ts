/* HQ's look on the team's pages (never on forms respondents fill in): HQ's font (Lato), its green for OpnForm's blue,
   its radius, and HQ's dark mode. HQ frames every app with ?theme=light|dark (EmbedToolPage); the choice is kept in a
   cookie so links inside the app and visits outside HQ keep it. Dark works by moving OpnForm's colour variables onto
   HQ's dark palette (OpnForm's own dark mode leaves most of its pages white), and the editor's form preview keeps the
   form's own colours. Served by the Worker (/_moves/hq.css), so a change ships without rebuilding the image. */

export type Theme = "light" | "dark";
export const THEME_COOKIE = "hq_theme";
/** Bump when HQ_CSS changes: browsers keep it a year. */
export const CSS_PATH = "/_moves/hq.v4.css";

/** ?theme= from HQ wins, then the cookie, else light. Anything else is ignored. */
export function themeOf(url: URL, cookie: string | null): { theme: Theme; fromUrl: boolean } {
  const q = url.searchParams.get("theme");
  if (q === "light" || q === "dark") return { theme: q, fromUrl: true };
  const c = cookie?.match(/(?:^|;\s*)hq_theme=(light|dark)/)?.[1] as Theme | undefined;
  return { theme: c ?? "light", fromUrl: false };
}

export const themeCookie = (t: Theme) => `${THEME_COOKIE}=${t}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`;

/** HQ's green (#007A5A, dark #148567) as a ramp in place of Tailwind's blue, OpenForm's primary. */
const GREEN = { 50: "#E6F4EF", 100: "#C7E8DB", 200: "#95D3BD", 300: "#58B896", 400: "#26A07A", 500: "#148567", 600: "#007A5A", 700: "#00664B", 800: "#00523D", 900: "#003D2D", 950: "#00261C" };
/** On HQ's dark background the text shades need to be lighter to read. */
const GREEN_DARK = { ...GREEN, 400: "#2EE59D", 500: "#1FA67D", 600: "#148567", 700: "#36C08F" };
/** OpnForm's neutral ramp (Nuxt UI's old-neutral), restored inside the form preview. */
const NEUTRAL_LIGHT = { 50: "oklch(98.5% 0 none)", 100: "oklch(97% 0 none)", 200: "oklch(92.2% 0 none)", 300: "oklch(87% 0 none)", 400: "oklch(70.8% 0 none)", 500: "oklch(55.6% 0 none)", 600: "oklch(43.9% 0 none)", 700: "oklch(37.1% 0 none)", 800: "oklch(26.9% 0 none)", 900: "oklch(20.5% 0 none)", 950: "oklch(14.5% 0 none)" };
/** The same ramp turned around onto HQ's dark tokens (src/index.css .dark in HQ): background #1A1D21, card #222529,
    muted #2C2F33, border #35373B, muted text #ABABAD, text #D1D2D3, strong text #F8F8F8. */
const NEUTRAL_DARK = { 50: "#1F2226", 100: "#2C2F33", 200: "#35373B", 300: "#44474C", 400: "#6B6D71", 500: "#8E8F92", 600: "#ABABAD", 700: "#D1D2D3", 800: "#E4E4E5", 900: "#F8F8F8", 950: "#FFFFFF" };

const ramp = (name: string, r: Record<number, string>) => Object.entries(r).map(([k, v]) => `--${name}-${k}:${v}`).join(";");
const neutral = (r: Record<number, string>) => `${ramp("ui-color-neutral", r)};${ramp("color-neutral", r)};${ramp("color-gray", r)}`;

export const HQ_CSS = `
html.hq{${ramp("color-blue", GREEN)};--ui-radius:.375rem}
/* OpnForm's own controls (toggles, inputs' focus rings) take the default form colour inline: HQ's green on team pages, except in
   the editor's preview, which shows the form as respondents see it. */
html.hq [style*="--form-color: #3B82F6" i]:not(.form-editor-preview *),html.hq [style*="--form-color:#3B82F6" i]:not(.form-editor-preview *){--form-color:var(--color-blue-600)!important}
html.hq [style*="--tw-ring-color: #3B82F6" i]:not(.form-editor-preview *),html.hq [style*="--tw-ring-color:#3B82F6" i]:not(.form-editor-preview *){--tw-ring-color:var(--color-blue-600)!important}
@layer hq{html.hq #app,html.hq body{font-family:Lato,"Helvetica Neue",Arial,ui-sans-serif,system-ui,sans-serif!important}}
html.hq-dark{color-scheme:dark;${ramp("color-blue", GREEN_DARK)};${neutral(NEUTRAL_DARK)};--color-white:#1A1D21;--color-black:#F8F8F8;
--ui-bg:#1A1D21;--ui-bg-muted:#222529;--ui-bg-elevated:#222529;--ui-bg-accented:#2C2F33;--ui-bg-inverted:#F8F8F8;
--ui-text:#D1D2D3;--ui-text-highlighted:#F8F8F8;--ui-text-muted:#ABABAD;--ui-text-dimmed:#8E8F92;--ui-text-toned:#D1D2D3;--ui-text-inverted:#1A1D21;
--ui-border:#35373B;--ui-border-muted:#2C2F33;--ui-border-accented:#44474C;--ui-border-inverted:#F8F8F8}
html.hq-dark body,html.hq-dark #app{background:#1A1D21;color:#D1D2D3}
html.hq-dark .text-white{color:#fff}
html.hq-dark img{color-scheme:light}
html.hq-dark .form-editor-preview>div{${neutral(NEUTRAL_LIGHT)};--color-white:#fff;--color-black:#000;color-scheme:light;
--ui-bg:#fff;--ui-bg-muted:${NEUTRAL_LIGHT[50]};--ui-bg-elevated:${NEUTRAL_LIGHT[100]};--ui-bg-accented:${NEUTRAL_LIGHT[200]};--ui-bg-inverted:${NEUTRAL_LIGHT[900]};
--ui-text:${NEUTRAL_LIGHT[700]};--ui-text-highlighted:${NEUTRAL_LIGHT[900]};--ui-text-muted:${NEUTRAL_LIGHT[500]};--ui-text-dimmed:${NEUTRAL_LIGHT[400]};--ui-text-toned:${NEUTRAL_LIGHT[600]};--ui-text-inverted:#fff;
--ui-border:${NEUTRAL_LIGHT[200]};--ui-border-muted:${NEUTRAL_LIGHT[200]};--ui-border-accented:${NEUTRAL_LIGHT[300]};--ui-border-inverted:${NEUTRAL_LIGHT[900]}}
`.trim();

/** In <head>, before anything paints: the classes (kept if the app rewrites <html class>), Lato and the stylesheet. */
export function themeHead(theme: Theme): string {
  const cls = theme === "dark" ? "hq hq-dark" : "hq";
  return `<script>(function(){var c=${JSON.stringify(cls)}.split(" "),h=document.documentElement;function a(){c.forEach(function(x){h.classList.contains(x)||h.classList.add(x)})}a();new MutationObserver(a).observe(h,{attributes:true,attributeFilter:["class"]})})()</script>`
    + `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Lato:wght@400;700;900&display=swap">`
    + `<link rel="stylesheet" href="${CSS_PATH}">`;
}
