import { createRequire } from "node:module";

/** Stdio peer for tests that exercise the production Codex invocation driver. */
export const codexAppServerFixture = String.raw`
const rpcLines = (await import("node:readline")).createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const rpcWrite = value => process.stdout.write(JSON.stringify(value) + "\n");
async function rpcRead(...methods) {
  const line = await rpcLines.next();
  if (line.done) throw Error("Codex fixture reached EOF waiting for " + methods);
  const request = JSON.parse(line.value);
  if (!methods.includes(request.method)) throw Error("Unexpected Codex request " + request.method);
  return request;
}
let rpcThread, rpcOpen, rpcTurnId = "fixture-turn";
async function openCodexTurn(newId, chooseId) {
  if (process.argv.slice(-3).join(" ") !== "app-server --listen stdio://") throw Error("Expected the stdio app-server");
  const init = await rpcRead("initialize");
  rpcWrite({ id: init.id, result: { userAgent: "test" } });
  await rpcRead("initialized");
  const readConfig = await rpcRead("config/read");
  const raw = process.argv.find(arg => arg.startsWith("mcp_servers="));
  const { parse } = (await import("node:module")).createRequire(import.meta.url)(${JSON.stringify(createRequire(import.meta.url).resolve("smol-toml"))});
  const { mcp_servers } = parse(raw);
  // Include an inherited server and a config/read-only field. Neither may
  // leak back into the trusted invocation table used to open the thread.
  const effective = structuredClone(mcp_servers);
  effective.unselected = { command: "unselected" };
  for (const server of Object.values(effective)) server.tool_timeout_sec ??= null;
  rpcWrite({ id: readConfig.id, result: { config: { mcp_servers: effective }, origins: {} } });
  rpcOpen = await rpcRead("thread/start", "thread/resume");
  const { deepStrictEqual } = await import("node:assert/strict");
  deepStrictEqual(rpcOpen.params.config.mcp_servers, JSON.parse(JSON.stringify(mcp_servers)));
  rpcThread = chooseId ? chooseId(rpcOpen) : rpcOpen.params.threadId ?? newId;
  rpcWrite({ id: rpcOpen.id, result: { thread: { id: rpcThread } } });
  const start = await rpcRead("turn/start");
  if (start.params.threadId !== rpcThread) throw Error("Turn sent to a different thread");
  rpcWrite({ id: start.id, result: { turn: { id: rpcTurnId } } });
  return start.params.input[0].text;
}
function rpcNotify(method, params) {
  rpcWrite({ method, params: { threadId: rpcThread, turnId: rpcTurnId, ...params } });
}
async function completeCodexTurn(items, usage, summaryItems = [], tail = []) {
  for (const item of items) rpcNotify("item/completed", { item });
  rpcNotify("turn/completed", { turn: { id: rpcTurnId, status: "completed", usage, items: summaryItems } });
  for (const frame of tail) rpcNotify(frame.method, frame.params);
  const close = await rpcRead("thread/unsubscribe");
  if (close.params.threadId !== rpcThread) throw Error("Wrong unsubscribe thread");
  rpcWrite({ id: close.id, result: { status: "unsubscribed" } });
}
`;
