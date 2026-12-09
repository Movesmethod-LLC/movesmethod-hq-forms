// A tiny SMTP server on 127.0.0.1:2525 for Laravel's mailer: each message is posted as raw MIME to
// http://mail.internal/send, which the Worker sends through Cloudflare Email Service (src/index.ts).
import net from "node:net";

net.createServer((sock) => {
  let from = "", to = [], data = null;
  const say = (s) => sock.write(s + "\r\n");
  let buf = "";
  say("220 forms-relay");
  sock.on("data", async (chunk) => {
    buf += chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data !== null) {
        if (line !== ".") { data.push(line.startsWith("..") ? line.slice(1) : line); continue; }
        const raw = data.join("\r\n"); data = null;
        try {
          const r = await fetch("http://mail.internal/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from, to, raw }) });
          say(r.ok ? "250 queued" : `451 relay ${r.status}`);
          if (!r.ok) console.error("[smtp-relay]", r.status, await r.text());
        } catch (e) { console.error("[smtp-relay]", e); say("451 relay failed"); }
        continue;
      }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === "EHLO" || cmd === "HELO") say("250 forms-relay");
      else if (cmd === "MAIL") { from = (line.match(/<([^>]*)>/) || [])[1] || ""; to = []; say("250 ok"); }
      else if (cmd === "RCPT") { to.push((line.match(/<([^>]*)>/) || [])[1] || ""); say("250 ok"); }
      else if (cmd === "DATA") { data = []; say("354 go"); }
      else if (cmd === "RSET") { from = ""; to = []; say("250 ok"); }
      else if (cmd === "NOOP") say("250 ok");
      else if (cmd === "QUIT") { say("221 bye"); sock.end(); }
      else say("502 no");
    }
  });
  sock.on("error", () => {});
}).listen(2525, "127.0.0.1");
