/** A deploy swaps the container: a request caught mid-swap gets the containers library's 500 "Container suddenly
    disconnected, try again". Page loads and other reads (GET, HEAD) are asked once more, after a pause, so nobody sees it;
    writes are never repeated. */
export async function steady(method: string, run: () => Promise<Response>, pauseMs = 2000): Promise<Response> {
  const res = await run();
  if (res.status !== 500 || (method !== "GET" && method !== "HEAD")) return res;
  if (!(await res.clone().text()).startsWith("Container suddenly disconnected")) return res;
  await new Promise(r => setTimeout(r, pauseMs));
  return run();
}
