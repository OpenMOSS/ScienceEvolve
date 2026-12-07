import { createServer } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

/** Local deterministic Chat Completions model for the CLI experiment. */
export async function startBtwModel(onRequest = async () => {}) {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      let body = "";
      for await (const part of req) body += part;
      const { messages, model } = JSON.parse(body);
      const { projectSnapshot: snapshot } = JSON.parse(messages[1].content);
      const questions = messages.slice(2).filter(m => m.role === "user").map(m => m.content);
      await onRequest({ snapshot, questions }, res);
      if (res.destroyed) return;
      const current = snapshot.nodes.find(n => n.nodeRunId === snapshot.activeNodeRunId);
      const answer = `旁路第 ${questions.length} 轮。项目检查点 ${snapshot.checkpointStatus}，` +
        (current ? `调度节点 ${current.nodeId} 为 ${current.status}。` : "当前没有活动节点。") +
        (questions.length > 1 ? ` 上一问是「${questions.at(-2)}」。` : "");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model,
        choices: [{ message: { role: "assistant", content: answer } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }));
    } catch {
      if (!res.destroyed) res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${server.address().port}/v1/chat/completions` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await startBtwModel();
  process.stdout.write(url + "\n");
}
