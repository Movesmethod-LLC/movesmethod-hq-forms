import { expect, test } from "bun:test";
import { steady } from "../src/steady";

const gone = () => new Response("Container suddenly disconnected, try again", { status: 500 });
const seq = (...rs: Response[]) => { let i = 0; const run = async () => rs[i++]; return { run, calls: () => i }; };

test("a read caught mid-swap is asked once more", async () => {
  const s = seq(gone(), new Response("ok"));
  const res = await steady("GET", s.run, 0);
  expect(await res.text()).toBe("ok");
  expect(s.calls()).toBe(2);
});
test("only once: a second disconnect is answered as is", async () => {
  const s = seq(gone(), gone(), new Response("ok"));
  expect((await steady("GET", s.run, 0)).status).toBe(500);
  expect(s.calls()).toBe(2);
});
test("writes and other errors are never repeated", async () => {
  const w = seq(gone(), new Response("ok"));
  expect((await steady("POST", w.run, 0)).status).toBe(500);
  expect(w.calls()).toBe(1);
  const e = seq(new Response("Laravel error", { status: 500 }), new Response("ok"));
  expect(await (await steady("GET", e.run, 0)).text()).toBe("Laravel error");
  expect(e.calls()).toBe(1);
});
