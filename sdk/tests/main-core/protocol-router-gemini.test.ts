import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { GatewayProtocol } from "../../src/core/agent-runtime.js";
import {
  convertProtocolResponse,
  convertStreamEvent,
  normalizeIncomingRequest,
  routeProtocolRequest,
  startProtocolProxy as startValidatedProtocolProxy,
  type ProtocolProxy,
  type ProtocolProxyOptions
} from "../../src/core/protocol-router.js";

const startProtocolProxy = (options: ProtocolProxyOptions) =>
  startValidatedProtocolProxy({
    ...options,
    validateGatewayTarget: async () => undefined
  });

const GEMINI_SKIP_THOUGHT_SIGNATURE = "c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function startUpstreamServer(
  handler: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? JSON.parse(text) as Record<string, unknown> : {};
      } catch {
        parsed = {};
      }
      handler(req, parsed, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}/v1`, close };
}

function parseSseJsonPayloads(raw: string): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      frames.push(JSON.parse(payload) as Record<string, unknown>);
    }
  }
  return frames;
}

describe("Gemini protocol routing (unit)", () => {
  it("normalizes agy parametersJsonSchema, uppercase Gemini schemas, and role=model functionResponse", () => {
    const normalized = normalizeIncomingRequest({
      model: "gemini-3.1-pro-preview",
      stream: true,
      systemInstruction: { parts: [{ text: "System guidance" }] },
      contents: [
        { role: "user", parts: [{ text: "Run the check" }] },
        {
          role: "model",
          parts: [
            { text: "Internal reasoning", thought: true },
            {
              functionCall: {
                id: "call-uuid-1",
                name: "mcp_scienceevolve-mcp_run_check",
                args: { target: "unit", toolSummary: "Run check" }
              }
            }
          ]
        },
        // Real agy Go SDK quirk: functionResponse arrives under role: "model".
        {
          role: "model",
          parts: [
            {
              functionResponse: {
                id: "call-uuid-1",
                name: "mcp_scienceevolve-mcp_run_check",
                response: { result: "{\"ok\":true}" }
              }
            }
          ]
        }
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: "mcp_scienceevolve-mcp_run_check",
              description: "Check tool",
              parametersJsonSchema: {
                type: "object",
                properties: {
                  target: { type: "string" },
                  toolSummary: { type: "string" }
                },
                required: ["target", "toolSummary"],
                additionalProperties: false
              }
            },
            {
              name: "legacy_tool",
              description: "Legacy uppercase schema",
              parameters: {
                type: "OBJECT",
                properties: {
                  count: { type: "INTEGER" }
                },
                required: ["count"]
              }
            }
          ]
        }
      ],
      generationConfig: {
        maxOutputTokens: 2048,
        temperature: 0.2
      }
    }, "gemini");

    expect(normalized.maxOutputTokens).toBe(2048);
    expect(normalized.temperature).toBe(0.2);
    expect(normalized.tools).toEqual([
      expect.objectContaining({
        name: "mcp_scienceevolve-mcp_run_check",
        inputSchema: expect.objectContaining({
          type: "object",
          required: ["target", "toolSummary"]
        })
      }),
      expect.objectContaining({
        name: "legacy_tool",
        inputSchema: expect.objectContaining({
          type: "object",
          properties: { count: { type: "integer" } },
          required: ["count"]
        })
      })
    ]);
    expect(normalized.messages).toEqual([
      { role: "system", content: "System guidance" },
      { role: "user", content: "Run the check" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{
          id: "call-uuid-1",
          name: "mcp_scienceevolve-mcp_run_check",
          arguments: "{\"target\":\"unit\",\"toolSummary\":\"Run check\"}"
        }]
      },
      {
        role: "tool",
        toolCallId: "call-uuid-1",
        name: "mcp_scienceevolve-mcp_run_check",
        content: "{\"result\":\"{\\\"ok\\\":true}\"}"
      }
    ]);
  });

  it("converts upstream responses and stream events to Gemini format", () => {
    const upstreamChatResponse = {
      id: "chat_123",
      model: "gpt-5",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: "Done.",
          tool_calls: [{
            id: "tc_1",
            type: "function",
            function: {
              name: "run_command",
              arguments: "{\"CommandLine\":\"echo hi\",\"WaitMsBeforeAsync\":5000,\"toolSummary\":\"Echo\"}"
            }
          }]
        },
        finish_reason: "tool_calls"
      }],
      usage: {
        prompt_tokens: 120,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens: 30,
        total_tokens: 150
      }
    };

    const response = convertProtocolResponse(
      upstreamChatResponse,
      "chat-completions",
      "gemini",
      "gpt-5"
    );

    const candidates = response.candidates as Array<Record<string, unknown>>;
    expect(candidates).toHaveLength(1);
    const content = candidates[0]!.content as { role: string; parts: Array<Record<string, unknown>> };
    expect(content.role).toBe("model");
    expect(content.parts[0]).toEqual({ text: "Done." });
    expect(content.parts[1]).toMatchObject({
      functionCall: {
        id: "tc_1",
        name: "run_command",
        args: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000, toolSummary: "Echo" }
      },
      thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE
    });
    expect(response.usageMetadata).toEqual({
      promptTokenCount: 120,
      candidatesTokenCount: 30,
      cachedContentTokenCount: 40,
      totalTokenCount: 150
    });

    const deltaEvents = convertStreamEvent(
      { type: "text_delta", text: "Hello" },
      "gemini",
      "gpt-5",
      "chat-completions",
      "gem_1"
    );
    expect(deltaEvents).toHaveLength(1);
    expect(deltaEvents[0]).toMatchObject({
      responseId: "gem_1",
      modelVersion: "gpt-5",
      candidates: [{ content: { role: "model", parts: [{ text: "Hello" }] }, index: 0 }]
    });

    const thoughtEvents = convertStreamEvent(
      { type: "reasoning_delta", text: "Thinking..." },
      "gemini",
      "gpt-5",
      "chat-completions",
      "gem_1"
    );
    expect(thoughtEvents[0]).toMatchObject({
      candidates: [{ content: { role: "model", parts: [{ text: "Thinking...", thought: true }] }, index: 0 }]
    });

    const roundTripped = convertProtocolResponse(
      response,
      "gemini",
      "chat-completions",
      "gpt-5"
    ) as { choices: Array<{ message: { content: string; tool_calls: Array<{ function: { name: string } }> } }> };
    expect(roundTripped.choices[0]!.message.content).toBe("Done.");
    expect(roundTripped.choices[0]!.message.tool_calls).toHaveLength(1);
    expect(roundTripped.choices[0]!.message.tool_calls[0]!.function.name).toBe("run_command");
  });

  it("maps Gemini requests into all three upstream Gateway protocols", () => {
    const normalized = normalizeIncomingRequest({
      model: "gpt-5-gateway",
      stream: false,
      systemInstruction: { parts: [{ text: "Be concise" }] },
      contents: [{ role: "user", parts: [{ text: "Ping" }] }],
      tools: [{
        functionDeclarations: [{
          name: "mcp_srv_ping",
          description: "Ping",
          parametersJsonSchema: { type: "object", properties: { msg: { type: "string" } } }
        }]
      }]
    }, "gemini");
    for (const target of ["responses", "chat-completions", "anthropic-messages"] as const) {
      const routed = routeProtocolRequest(normalized, target);
      expect(routed.body.model).toBe("gpt-5-gateway");
      expect(Array.isArray(routed.body.tools)).toBe(true);
      expect((routed.body.tools as unknown[]).length).toBe(1);
    }
  });
});

describe("Gemini protocol proxy loopback integration", () => {
  it.each<GatewayProtocol>(["responses", "chat-completions", "anthropic-messages"])(
    "streams text and multi-chunk tool calls for gemini -> %s, rewrites upstreamModel, and enforces x-goog-api-key",
    async (targetProtocol) => {
      const receivedRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
      const upstream = await startUpstreamServer((req, body, res) => {
        receivedRequests.push({ path: req.url ?? "", body });
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;

        if (!hasTools) {
          if (targetProtocol === "responses") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Aux Title" })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })}\n\n`);
            res.end();
            return;
          }
          if (targetProtocol === "chat-completions") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Aux Title" }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Aux Title" } })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 2 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
          res.end();
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream" });
        if (targetProtocol === "responses") {
          res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Calling sentinel." })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "mcp_smoke_scienceevolve_read_smoke_sentinel", arguments: "" } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{\"toolSummary\":" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "\"Read sentinel\"}" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{\"toolSummary\":\"Read sentinel\"}" })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 } } })}\n\n`);
        } else if (targetProtocol === "chat-completions") {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Calling sentinel." }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "mcp_smoke_scienceevolve_read_smoke_sentinel", arguments: "{\"toolSummary\":" } }] }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"Read sentinel\"}" } }] }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 } })}\n\n`);
          res.write("data: [DONE]\n\n");
        } else {
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Calling sentinel." } })}\n\n`);
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call_1", name: "mcp_smoke_scienceevolve_read_smoke_sentinel", input: {} } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"toolSummary\":" } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"Read sentinel\"}" } })}\n\n`);
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: 100, output_tokens: 25 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        }
        res.end();
      });

      const proxy: ProtocolProxy = await startProtocolProxy({
        sourceProtocol: "gemini",
        targetProtocol,
        gatewayUrl: upstream.url,
        gatewayApiKey: "upstream-secret",
        upstreamModel: "configured-upstream-model",
        requiredToolName: "scienceevolve_read_smoke_sentinel",
        force: true,
        modelFetch: fetch
      });
      cleanups.push(() => proxy.close());

      const geminiBase = proxy.baseUrl.replace(/\/v1\/?$/, "");

      const unauth = await fetch(
        `${geminiBase}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": "wrong-token" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] })
        }
      );
      expect(unauth.status).toBe(401);

      const auxRes = await fetch(
        `${geminiBase}/v1beta/models/gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "Generate title" }] }],
            tools: []
          })
        }
      );
      expect(auxRes.status).toBe(200);
      const auxFrames = parseSseJsonPayloads(await auxRes.text());
      expect(auxFrames.some((frame) => JSON.stringify(frame).includes("Aux Title"))).toBe(true);
      expect(receivedRequests[0]!.body.model).toBe("configured-upstream-model");

      const mainRes = await fetch(
        `${geminiBase}/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: "Call the sentinel." }] },
            contents: [{ role: "user", parts: [{ text: "Read sentinel now." }] }],
            tools: [{
              functionDeclarations: [{
                name: "mcp_smoke_scienceevolve_read_smoke_sentinel",
                description: "Read smoke sentinel",
                parametersJsonSchema: {
                  type: "object",
                  properties: { toolSummary: { type: "string" } },
                  required: ["toolSummary"]
                }
              }]
            }]
          })
        }
      );
      expect(mainRes.status).toBe(200);
      const frames = parseSseJsonPayloads(await mainRes.text());
      const parts = frames.flatMap((frame) => {
        const cands = Array.isArray(frame.candidates) ? frame.candidates : [];
        const content = (cands[0] as Record<string, unknown> | undefined)?.content as Record<string, unknown> | undefined;
        return Array.isArray(content?.parts) ? content.parts as Array<Record<string, unknown>> : [];
      });
      expect(parts.some((part) => part.text === "Calling sentinel.")).toBe(true);
      const fnPart = parts.find((part) => part.functionCall !== undefined);
      expect(fnPart).toMatchObject({
        functionCall: {
          id: "call_1",
          name: "mcp_smoke_scienceevolve_read_smoke_sentinel",
          args: { toolSummary: "Read sentinel" }
        },
        thoughtSignature: GEMINI_SKIP_THOUGHT_SIGNATURE
      });
      const lastFrame = frames[frames.length - 1]!;
      expect((lastFrame.candidates as Array<Record<string, unknown>>)[0]!.finishReason).toBe("STOP");
      expect(lastFrame.usageMetadata).toMatchObject({
        promptTokenCount: 100,
        candidatesTokenCount: 25
      });
      expect(receivedRequests[1]!.body.model).toBe("configured-upstream-model");
    }
  );

  it("supports buffered-json deliveryMode and non-streaming :generateContent plus Gemini error envelopes", async () => {
    let failNext = false;
    const upstream = await startUpstreamServer((_req, body, res) => {
      if (failNext) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream overloaded" } }));
        return;
      }
      expect(body.stream).toBe(false);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chat_buf_1",
        model: body.model,
        choices: [{
          message: { role: "assistant", content: "Buffered OK" },
          finish_reason: "stop"
        }],
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 }
      }));
    });

    const proxy = await startProtocolProxy({
      sourceProtocol: "gemini",
      targetProtocol: "chat-completions",
      gatewayUrl: upstream.url,
      gatewayApiKey: "upstream-secret",
      upstreamModel: "buffered-model",
      deliveryMode: "buffered-json",
      force: true,
      modelFetch: fetch
    });
    cleanups.push(() => proxy.close());
    const geminiBase = proxy.baseUrl.replace(/\/v1\/?$/, "");

    const sseRes = await fetch(
      `${geminiBase}/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] })
      }
    );
    expect(sseRes.status).toBe(200);
    const sseFrames = parseSseJsonPayloads(await sseRes.text());
    expect(sseFrames.some((frame) => JSON.stringify(frame).includes("Buffered OK"))).toBe(true);

    const jsonRes = await fetch(
      `${geminiBase}/v1beta/models/gemini-3.1-pro:generateContent?key=${encodeURIComponent(proxy.token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello json" }] }] })
      }
    );
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json() as Record<string, unknown>;
    expect(JSON.stringify(jsonBody)).toContain("Buffered OK");

    failNext = true;
    const errRes = await fetch(
      `${geminiBase}/v1beta/models/gemini-3.1-pro:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "fail" }] }] })
      }
    );
    expect(errRes.status).toBe(503);
    const errJson = await errRes.json() as { error?: { code?: number; status?: string; message?: string } };
    expect(errJson.error?.code).toBe(503);
    expect(errJson.error?.status).toBe("UNAVAILABLE");
    expect(errJson.error?.message).toContain("upstream overloaded");
  });

  it("emits valid Gemini data: {} keepalive frames instead of SSE comments while awaiting slow upstream output", async () => {
    const upstream = await startUpstreamServer((_req, _body, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Slow OK" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }, 320);
    });

    const proxy = await startProtocolProxy({
      sourceProtocol: "gemini",
      targetProtocol: "chat-completions",
      gatewayUrl: upstream.url,
      gatewayApiKey: "upstream-secret",
      upstreamModel: "slow-model",
      timeoutMs: 1_500,
      force: true,
      modelFetch: fetch
    });
    cleanups.push(() => proxy.close());
    const geminiBase = proxy.baseUrl.replace(/\/v1\/?$/, "");

    const sseRes = await fetch(
      `${geminiBase}/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "slow please" }] }] })
      }
    );
    expect(sseRes.status).toBe(200);
    const rawSse = await sseRes.text();
    const nonEmptyLines = rawSse.split(/\r?\n/).filter((line) => line.length > 0);
    expect(nonEmptyLines.length).toBeGreaterThanOrEqual(2);
    // Antigravity's Go genai iterateResponseStream rejects SSE comment lines (`: ...`).
    for (const line of nonEmptyLines) {
      expect(line.startsWith("data: ")).toBe(true);
      expect(line.startsWith(":")).toBe(false);
    }
    const frames = parseSseJsonPayloads(rawSse);
    expect(frames.some((frame) => Object.keys(frame).length === 0)).toBe(true);
    expect(frames.some((frame) => JSON.stringify(frame).includes("Slow OK"))).toBe(true);
  });

  it("rejects Gemini googleSearch-only grounding requests on non-Gemini gateways without poisoning subsequent turns", async () => {
    let upstreamHits = 0;
    const upstream = await startUpstreamServer((_req, body, res) => {
      upstreamHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chat_after_gs",
        model: body.model,
        choices: [{ message: { role: "assistant", content: "Normal turn OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
      }));
    });

    const proxy = await startProtocolProxy({
      sourceProtocol: "gemini",
      targetProtocol: "chat-completions",
      gatewayUrl: upstream.url,
      gatewayApiKey: "upstream-secret",
      upstreamModel: "third-party-model",
      force: true,
      modelFetch: fetch
    });
    cleanups.push(() => proxy.close());
    const geminiBase = proxy.baseUrl.replace(/\/v1\/?$/, "");

    const gsRes = await fetch(
      `${geminiBase}/v1beta/models/gemini-3.1-flash-lite-preview:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Balbi 2023 Fermi paradox" }] }],
          tools: [{ googleSearch: {} }]
        })
      }
    );
    expect(gsRes.status).toBe(400);
    const gsBody = await gsRes.json() as { error?: { code?: number; status?: string; message?: string } };
    expect(gsBody.error?.code).toBe(400);
    expect(gsBody.error?.status).toBe("INVALID_ARGUMENT");
    expect(gsBody.error?.message).toContain("googleSearch");
    expect(upstreamHits).toBe(0);
    expect(proxy.getFailure?.()).toBeUndefined();

    // Subsequent normal request on the same proxy must still succeed cleanly.
    const normalRes = await fetch(
      `${geminiBase}/v1beta/models/gemini-3.1-pro-preview:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": proxy.token },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "continue normally" }] }]
        })
      }
    );
    expect(normalRes.status).toBe(200);
    expect(upstreamHits).toBe(1);
    expect(JSON.stringify(await normalRes.json())).toContain("Normal turn OK");
  });
});
