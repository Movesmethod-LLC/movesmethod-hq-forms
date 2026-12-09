/* Forms anywhere (README "Forms in any app"): one script, served at /_moves/embed.js, for any Moves app.

     <script src="https://forms.movesmethodhq.com/_moves/embed.js"></script>   (the old host's copy frames the old host)
     MovesForms.open({ onSaved: form => … })            // make a form in an overlay; form = { id, slug, title, url }
     MovesForms.open({ form: "slug", onSaved, onClose }) // edit one
     MovesForms.embed("#apply", "slug")                 // show a form to fill in, sized to its content

   The overlay is the Forms editor itself in a frame: the person is signed in through HQ as anywhere else (same site,
   so the Forms session carries over). It closes when the form is saved (OpnForm's own "formSaved" editor event) or on
   Back, Escape or ×. Respondent embeds use OpnForm's widget (/widgets/iframe.min.js, initEmbed). */

export const EMBED_PATH = "/_moves/embed.js";

export const embedScript = (origin: string) => `(function(){
if (window.MovesForms) return;
var O = ${JSON.stringify(origin)}, cur = null;
function themeOf(t){
  if (t === "dark" || t === "light") return t;
  var d = document.documentElement;
  if (d.classList.contains("dark") || d.getAttribute("data-theme") === "dark") return "dark";
  if (d.classList.contains("light") || d.getAttribute("data-theme") === "light") return "light";
  return window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function el(tag, css, attrs){ var e = document.createElement(tag); if (css) e.style.cssText = css; for (var k in attrs || {}) e.setAttribute(k, attrs[k]); return e; }
function close(){
  if (!cur) return;
  var c = cur; cur = null;
  removeEventListener("message", c.onMsg); removeEventListener("keydown", c.onKey, true);
  document.documentElement.style.overflow = c.overflow;
  c.wrap.remove();
  if (c.opts.onClose) try { c.opts.onClose(); } catch (e) { console.error(e); }
}
function open(opts){
  opts = opts || {}; close();
  var t = themeOf(opts.theme), dark = t === "dark";
  var bg = dark ? "#1A1D21" : "#FFFFFF", fg = dark ? "#F8F8F8" : "#1D1C1D", line = dark ? "#35373B" : "#E4E4E5", muted = dark ? "#ABABAD" : "#616061";
  // OpenForm's editor needs a frame at least 768px wide (narrower, it only says "not optimized for mobile"): edge to edge
  // below 864px, and on a phone a plain note instead of the frame.
  var tight = innerWidth < 864, phone = innerWidth < 768;
  var wrap = el("div", "position:fixed;inset:0;z-index:2147483000;background:rgba(15,17,20,.55);display:flex;align-items:center;justify-content:center;padding:" + (tight ? "0" : "24px") + ";box-sizing:border-box",
    { role: "dialog", "aria-modal": "true", "aria-label": opts.title || (opts.form ? "Edit form" : "New form") });
  var panel = el("div", "position:relative;width:100%;max-width:1440px;height:100%;background:" + bg + ";color:" + fg + ";border-radius:" + (tight ? "0" : "12px") + ";overflow:hidden;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.35);font:600 15px/1.2 Lato,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif");
  var head = el("div", "flex:none;height:48px;display:flex;align-items:center;gap:8px;padding:0 8px 0 16px;border-bottom:1px solid " + line);
  var title = el("div", "flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis");
  title.textContent = opts.title || (opts.form ? "Edit form" : "New form");
  var x = el("button", "flex:none;width:32px;height:32px;border:0;border-radius:6px;background:transparent;color:" + muted + ";cursor:pointer;display:flex;align-items:center;justify-content:center", { type: "button", "aria-label": "Close" });
  x.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
  x.onmouseenter = function(){ x.style.background = line; }; x.onmouseleave = function(){ x.style.background = "transparent"; };
  x.onclick = close;
  var body = el("div", "position:relative;flex:1;min-height:0");
  var wait = el("div", "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;color:" + muted + ";font-weight:400;font-size:14px;line-height:1.5");
  wait.textContent = phone ? "The form editor needs a bigger screen. Open this on a computer." : "Loading the form editor…";
  // _sdkParentOrigin: where OpenForm's editor posts formSaved. Without it, it guesses the outermost page (HQ), which
  // drops the message when this page is itself framed (Hiring inside HQ).
  var src = O + (opts.form ? "/forms/" + encodeURIComponent(opts.form) + "/edit" : "/forms/create") + "?theme=" + t + "&_sdkParentOrigin=" + encodeURIComponent(location.origin);
  var frame = el("iframe", "position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent", { src: src, title: title.textContent, allow: "microphone; camera; clipboard-write; fullscreen" });
  frame.onload = function(){ wait.remove(); };
  head.append(title, x); body.append(wait); if (!phone) body.append(frame); panel.append(head, body); wrap.append(panel);
  wrap.addEventListener("mousedown", function(e){ if (e.target === wrap) close(); });
  var c = cur = { wrap: wrap, opts: opts, overflow: document.documentElement.style.overflow,
    onKey: function(e){ if (e.key === "Escape") { e.stopPropagation(); close(); } },
    onMsg: function(e){
      if (e.origin !== O || e.source !== frame.contentWindow) return;
      var d = e.data;
      if (!d || d.type !== "opnform:editor:event") return;
      if (d.event === "formSaved" && d.payload && d.payload.form) {
        var f = d.payload.form; f.url = O + "/forms/" + f.slug;
        if (opts.onSaved) try { opts.onSaved(f, { isNew: !!d.payload.isNew }); } catch (err) { console.error(err); }
        if (cur === c) close();
      } else if (d.event === "navigateBack") close();
    } };
  addEventListener("message", c.onMsg); addEventListener("keydown", c.onKey, true);
  document.documentElement.style.overflow = "hidden";
  document.body.append(wrap);
  x.focus();
}
var widget = null;
function embed(target, slug, opts){
  opts = opts || {};
  var host = typeof target === "string" ? document.querySelector(target) : target;
  if (!host || !slug) return null;
  var id = "moves-form-" + slug + "-" + Math.random().toString(36).slice(2, 8);
  var frame = el("iframe", "border:none;width:100%;min-height:" + (opts.minHeight || 500) + "px", { id: id, src: O + "/forms/" + encodeURIComponent(slug), title: opts.title || "Form", allow: "microphone; camera" });
  host.append(frame);
  widget = widget || new Promise(function(ok, no){ var s = el("script", "", { src: O + "/widgets/iframe.min.js" }); s.onload = ok; s.onerror = no; document.head.append(s); });
  widget.then(function(){ if (window.initEmbed) window.initEmbed(id); }, function(){});
  return frame;
}
window.MovesForms = { open: open, close: close, embed: embed, origin: O, url: function(slug){ return O + "/forms/" + slug; } };
document.dispatchEvent(new CustomEvent("movesforms:ready"));
})();`;
