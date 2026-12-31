import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { exactGet, exactSet } from "../src/cache/exact.js";
import { createRouter } from "../src/index.js";
import { checkQuota, hits } from "../src/ingress/auth.js";
import { AnthropicProvider, GeminiProvider } from "../src/providers/native.js";
import { OpenAICompatibleProvider } from "../src/providers/openaiCompatible.js";

// Runs the real server and library against a fake OpenAI-compatible upstream.
// No keys, no external network.
const root = path.resolve(__dirname, "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jev-router-test-"));
const configPath = path.join(dir, "config.yaml");
const toolCalls = [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }];
const tools = [{ type: "function", function: { name: "f" } }];
// Two parallel calls, arguments split across chunks, as OpenAI sends them.
const fragments = [
  { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "f", arguments: "" } }] },
  { tool_calls: [{ index: 0, function: { arguments: '{"x"' } }] },
  { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] },
  { tool_calls: [{ index: 1, id: "t2", type: "function", function: { name: "g", arguments: "{}" } }] },
];
const user = (content: string) => [{ role: "user" as const, content }];

let base = ""; // server with no gateway keys (open)
let keyedBase = ""; // server that requires a gateway key
let upstreamUrl = "";
const servers: ChildProcess[] = [];
let lastBody: any; // last request the upstream received

const upstream = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const body = (lastBody = JSON.parse(raw));
    if (body.model === "up-broken") {
      res.writeHead(400).end();
    } else if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const deltas = body.messages[0].content === "fragments" ? fragments : body.tools ? [{ tool_calls: toolCalls }] : [{ content: "one" }, { content: "two" }];
      for (const delta of deltas) res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    } else {
      const choice = body.tools
        ? { message: { content: null, tool_calls: toolCalls }, finish_reason: "tool_calls" }
        : { message: { content: `from ${body.model}` }, finish_reason: "stop" };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [choice] }));
    }
  });
});

const clearKeys = () => {
  for (const k of Object.keys(process.env)) if (/_API_KEYS?$/.test(k)) delete process.env[k];
};

const listen = (s: http.Server) =>
  new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

const post = (body: unknown) =>
  fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// SSE events are separated by a blank line; ignore comments.
const events = (text: string) => text.split("\n\n").filter((e) => e.startsWith("data:")).map((e) => e.slice(5).trim());

before(async () => {
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}/v1`;
  const model = (id: string, quality: number) => ({ provider: "ollama", upstreamModel: `up-${id}`, inputCostPer1M: 0, outputCostPer1M: 0, quality, latencyMs: 10 });
  const route = (...allow: string[]) => ({ priority: "quality", allow, max_cost_usd: 1 });
  const all = ["a", "b", "broken", "mock"];
  // JSON is valid YAML.
  fs.writeFileSync(configPath, JSON.stringify({
    server: { port: 4000 },
    tiers: { fast: all, balanced: all, powerful: all },
    models: { a: model("a", 0.8), b: model("b", 0.5), broken: model("broken", 0.99), mock: { ...model("mock", 1), provider: "mock" } },
    routes: { "chat.default": route("a"), "chat.b": route("b"), "chat.fallback": route("broken", "a"), "chat.mock": route("a", "mock") },
    jev: { order: ["local"], timeoutMs: 500, thresholds: { review: 0.6 }, breaker: { tripAfterFails: 5, cooldownMs: 1000 } },
    cache: { exact: { enabled: true, ttlMs: 60000 } },
    dispatcher: { perAttemptTimeoutMs: 3000, maxAttemptsPerModel: 1, backoffMs: [] },
  }));

  // Keep the developer's own .env and shell keys out of the tests.
  process.chdir(dir);
  clearKeys();
  [base, keyedBase] = await Promise.all([startServer(""), startServer("k1,k2,k3")]);
});

async function startServer(gatewayKeys: string): Promise<string> {
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const url = `http://127.0.0.1:${port}`;
  const loader = pathToFileURL(path.join(root, "node_modules/tsx/dist/loader.mjs")).href;
  servers.push(spawn(process.execPath, ["--import", loader, path.join(root, "src/server.ts")], {
    cwd: dir,
    env: { ...process.env, CONFIG_PATH: configPath, PORT: String(port), OLLAMA_BASE_URL: upstreamUrl, GATEWAY_API_KEYS: gatewayKeys },
    stdio: ["ignore", "ignore", "inherit"],
  }));
  for (let i = 0; i < 150; i++) {
    if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) return url;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}

after(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => { s.once("exit", r); s.kill(); })));
  upstream.close();
  process.chdir(root);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stream: every chunk is its own SSE event and [DONE] is sent once", async () => {
  const got = events(await (await post({ model: "a", messages: user("stream"), stream: true })).text());
  assert.equal(got.length, 3);
  assert.deepEqual(got.slice(0, 2).map((e) => JSON.parse(e).choices[0].delta.content), ["one", "two"]);
  assert.equal(got[2], "[DONE]");
});

test("stream: a tool-call-only reply after a fallback is not reported as an error", async () => {
  const got = events(await (await post({ model: "chat.fallback", messages: user("stream tools"), tools, stream: true })).text());
  assert.equal(got.length, 2);
  assert.deepEqual(JSON.parse(got[0]).choices[0].delta.tool_calls, toolCalls);
  assert.equal(got[1], "[DONE]");
});

test("cache: the same prompt to another model is not served from cache", async () => {
  const ask = async (model: string) => (await (await post({ model, messages: user("cache") })).json()) as any;
  assert.equal((await ask("a")).choices[0].message.content, "from up-a");
  assert.equal((await ask("b")).choices[0].message.content, "from up-b");
  const again = await ask("a");
  assert.equal(again.choices[0].message.content, "from up-a");
  assert.equal(again._router, undefined); // only uncached replies carry _router
});

test("tools: tool_calls and finish_reason survive, fresh and cached", async () => {
  for (const cached of [false, true]) {
    const res = (await (await post({ model: "a", messages: user("tools"), tools })).json()) as any;
    assert.equal(res._router === undefined, cached);
    assert.deepEqual(res.choices[0], {
      index: 0, message: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: "tool_calls",
    });
  }
});

test("library: cache respects the route, and chat() returns tool_calls", async () => {
  const router = await createRouter({ configPath, env: { OLLAMA_BASE_URL: upstreamUrl } });
  const ask = (route: string) => router.chat({ model: "auto", route, messages: user("lib") });
  assert.equal((await ask("chat.default")).content, "from up-a");
  assert.equal((await ask("chat.b")).content, "from up-b");
  assert.equal((await ask("chat.b")).cached, true);
  for (const cached of [false, true]) {
    const res = await router.chat({ model: "a", messages: user("lib tools"), tools });
    assert.equal(res.cached, cached);
    assert.deepEqual(res.tool_calls, toolCalls);
    assert.equal(res.finish_reason, "tool_calls");
  }
});

test("library: stream() returns tool calls assembled from fragments", async () => {
  const router = await createRouter({ configPath, env: { OLLAMA_BASE_URL: upstreamUrl } });
  const it = router.stream({ model: "a", messages: user("fragments"), tools });
  const end = await it.next();
  assert.equal(end.done, true); // no text chunks
  assert.deepEqual((end.value as any).tool_calls, [
    { id: "t1", type: "function", function: { name: "f", arguments: '{"x":1}' } },
    { id: "t2", type: "function", function: { name: "g", arguments: "{}" } },
  ]);
});

test("library: chat() keeps tool_choice and response_format when it falls back", async () => {
  const router = await createRouter({ configPath, env: { OLLAMA_BASE_URL: upstreamUrl } });
  const response_format = { type: "json_object" };
  const res = await router.chat({ model: "broken", messages: user("fallback"), tools, tool_choice: "required", response_format });
  assert.equal(res.model, "a");
  assert.equal(res.fallback, true);
  assert.equal(lastBody.tool_choice, "required");
  assert.deepEqual(lastBody.response_format, response_format);
});

test("mock: the server drops it from a route that has a usable real model", async () => {
  const res = await fetch(`${base}/v1/routing/decision`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: "hi", route: "chat.mock" }),
  });
  assert.deepEqual(((await res.json()) as any).eligible, ["a"]);
});

test("mock: shipped config uses it only until a real key is set", async () => {
  const example = path.join(root, "config.example.yaml");
  const prompts = ["hi", "Explain this Kubernetes error: CrashLoopBackOff", "Prove that Raft guarantees leader completeness"];

  const noKeys = await createRouter({ configPath: example });
  for (const p of prompts) assert.equal((await noKeys.chat({ model: "auto", messages: user(p) })).provider, "mock");

  // decide() never calls an LLM, so these fake keys are never sent.
  const oneKey = await createRouter({ configPath: example, env: { OPENAI_API_KEY: "test" } });
  const top = async (r: typeof oneKey) => Promise.all(prompts.map(async (p) => (await r.decide(p)).scored[0].id));
  for (const p of prompts) {
    for (const s of (await oneKey.decide(p)).scored) assert.equal(oneKey.config.models[s.id].provider, "openai");
  }
  const allKeys = await createRouter({ configPath: example, env: { GROQ_API_KEY: "test", ANTHROPIC_API_KEY: "test" } });
  assert.deepEqual(await top(allKeys), ["groq-llama", "claude-haiku", "claude-sonnet"]);

  // Asking for it by name still works.
  assert.equal((await allKeys.chat({ model: "mock-echo", messages: user("hi") })).provider, "mock");
});

test("openai: reasoning models get max_completion_tokens and no temperature", async () => {
  const sent = async (name: string, model: string, opts: { maxTokens?: number; temperature?: number }, stream = false) => {
    const p = new OpenAICompatibleProvider(name, upstreamUrl, "k");
    if (stream) await p.stream(user("params"), model, { ...opts, timeoutMs: 3000 }, () => {});
    else await p.chat(user("params"), model, { ...opts, timeoutMs: 3000 });
    const { max_tokens, max_completion_tokens, temperature } = lastBody;
    return { max_tokens, max_completion_tokens, temperature };
  };
  const none = { max_tokens: undefined, max_completion_tokens: undefined, temperature: undefined };
  const opts = { maxTokens: 50, temperature: 0.2 };
  for (const stream of [false, true]) {
    for (const model of ["gpt-5.6-terra", "o3"]) {
      assert.deepEqual(await sent("openai", model, opts, stream), { ...none, max_completion_tokens: 50 });
      // No small default cap: hidden reasoning tokens would use it up.
      assert.deepEqual(await sent("openai", model, {}, stream), none);
    }
    assert.deepEqual(await sent("openai", "gpt-4o-mini", opts, stream), { ...none, max_tokens: 50, temperature: 0.2 });
    assert.deepEqual(await sent("groq", "openai/gpt-oss-120b", opts, stream), { ...none, max_completion_tokens: 50, temperature: 0.2 });
    assert.equal((await sent("groq", "openai/gpt-oss-120b", {}, stream)).max_tokens, undefined);
  }
});

test("gemini: a Gemini key alone routes to Gemini, not the mock", async () => {
  clearKeys();
  const router = await createRouter({ configPath: path.join(root, "config.example.yaml"), env: { GEMINI_API_KEY: "test" } });
  for (const p of ["hi", "Prove that Raft guarantees leader completeness"]) {
    assert.deepEqual((await router.decide(p)).scored.map((s) => s.id), ["gemini-flash"]);
  }
});

test("openai: gpt-6-luna turns reasoning off only when tools are sent", async () => {
  const p = new OpenAICompatibleProvider("openai", upstreamUrl, "k");
  await p.chat(user("luna"), "gpt-6-luna", { timeoutMs: 3000, tools });
  assert.equal(lastBody.reasoning_effort, "none");
  await p.chat(user("luna"), "gpt-6-luna", { timeoutMs: 3000 });
  assert.equal(lastBody.reasoning_effort, undefined);
});

test("anthropic: current models get no temperature and room to think; stop reasons are mapped", async () => {
  const realFetch = globalThis.fetch;
  let sent: any;
  let stop_reason = "end_turn";
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(init.body as string);
    return Response.json({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "hi" }], stop_reason });
  }) as typeof fetch;
  try {
    const p = new AnthropicProvider("k");
    for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
      const r = await p.chat(user("x"), model, { timeoutMs: 1000, temperature: 0.2 });
      assert.equal("temperature" in sent, false);
      assert.equal(sent.max_tokens, 16000);
      assert.deepEqual([r.content, r.finish_reason], ["hi", "stop"]);
    }
    await p.chat(user("x"), "claude-sonnet-5-5", { timeoutMs: 1000, maxTokens: 50 });
    assert.equal(sent.max_tokens, 50);
    await p.chat(user("x"), "claude-haiku-4-5-20251001", { timeoutMs: 1000, temperature: 0.2 });
    assert.deepEqual([sent.temperature, sent.max_tokens], [0.2, 512]);
    for (const [from, to] of [["max_tokens", "length"], ["refusal", "content_filter"]]) {
      stop_reason = from;
      assert.equal((await p.chat(user("x"), "claude-sonnet-5-5", { timeoutMs: 1000 })).finish_reason, to);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("telemetry: needs a gateway key when keys are set, stays open in dev", async () => {
  const status = async (url: string, headers = {}) => (await fetch(`${url}/v1/telemetry/recent`, { headers })).status;
  assert.equal(await status(keyedBase), 401);
  assert.equal(await status(keyedBase, { authorization: "Bearer wrong" }), 401);
  assert.equal(await status(keyedBase, { authorization: "Bearer k1" }), 200);
  assert.equal(await status(base), 200);
});

const anthropicBody = JSON.stringify({ model: "a", max_tokens: 5, messages: user("quota") });

test("quota: /v1/messages counts once per request, however the key is sent", async () => {
  const ask = (headers: Record<string, string>) =>
    fetch(`${keyedBase}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: anthropicBody });
  const forms = [{ authorization: "Bearer k2" }, { "x-api-key": "k2" }];
  const first60 = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(forms[i % 2] as Record<string, string>)));
  assert.deepEqual(first60.filter((r) => r.status !== 200).length, 0);
  const over = await ask({ "x-api-key": "k2" });
  assert.equal(over.status, 429);
  assert.equal(((await over.json()) as any).error.type, "rate_limit_error");
});

// Uses extra loopback addresses, which macOS does not enable by default.
test("quota: keyless callers are limited per IP, not all together", { skip: process.platform === "darwin" }, async () => {
  const from = (localAddress: string, url: string, body: string) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(`${base}${url}`, { method: "POST", localAddress, headers: { "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject).end(body);
    });
  const legacy = JSON.stringify({ model: "a", prompt: "quota" });
  const first60 = await Promise.all(Array.from({ length: 60 }, () => from("127.0.0.2", "/v1/messages", anthropicBody)));
  assert.equal(first60.filter((s) => s !== 200).length, 0);
  assert.equal(await from("127.0.0.2", "/v1/messages", anthropicBody), 429);
  assert.equal(await from("127.0.0.2", "/v1/completions", legacy), 429);
  assert.equal(await from("127.0.0.3", "/v1/messages", anthropicBody), 200);
  assert.equal(await from("127.0.0.3", "/v1/completions", legacy), 200);
});

test("params: top_p, stop and seed reach the provider from every entry point", async () => {
  const sampling = { top_p: 0.1, stop: ["X"], seed: 7 };
  const got = () => ({ top_p: lastBody.top_p, stop: lastBody.stop, seed: lastBody.seed });
  await (await post({ model: "a", messages: user("params http"), ...sampling })).text();
  assert.deepEqual(got(), sampling);
  await (await post({ model: "a", messages: user("params sse"), ...sampling, stream: true })).text();
  assert.deepEqual(got(), sampling);
  const router = await createRouter({ configPath, env: { OLLAMA_BASE_URL: upstreamUrl } });
  await router.chat({ model: "a", messages: user("params lib"), ...sampling });
  assert.deepEqual(got(), sampling);
  const send = (url: string, body: unknown) => fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await (await send("/v1/completions", { model: "a", prompt: "params legacy", ...sampling })).text();
  assert.deepEqual(got(), sampling);
  await (await send("/v1/messages", { model: "a", max_tokens: 5, messages: user("params anthropic"), top_p: 0.1, stop_sequences: ["X"] })).text();
  assert.deepEqual(got(), { ...sampling, seed: undefined });
});

test("params: each provider gets only what it accepts", async () => {
  const opts = { timeoutMs: 3000, top_p: 0.1, stop: "X", seed: 7 };
  await new OpenAICompatibleProvider("openai", upstreamUrl, "k").chat(user("x"), "gpt-6-luna", opts);
  assert.deepEqual([lastBody.top_p, lastBody.stop, lastBody.seed], [undefined, undefined, 7]);

  const realFetch = globalThis.fetch;
  let sent: any;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(init.body as string);
    return Response.json({});
  }) as typeof fetch;
  try {
    const claude = new AnthropicProvider("k");
    await claude.chat(user("x"), "claude-sonnet-5-5", opts);
    assert.deepEqual([sent.top_p, sent.stop_sequences, sent.seed], [undefined, ["X"], undefined]);
    // Older models take top_p or temperature, not both.
    await claude.chat(user("x"), "claude-haiku-4-5-20251001", opts);
    assert.deepEqual([sent.top_p, sent.temperature], [0.1, undefined]);
    await new GeminiProvider("k").chat(user("x"), "gemini-3.5-flash-lite", opts);
    const { topP, stopSequences, seed } = sent.generationConfig;
    assert.deepEqual([topP, stopSequences, seed], [0.1, ["X"], 7]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("library: works in a new project with no config file", async () => {
  delete process.env.CONFIG_PATH; // cwd is a temp dir without config.example.yaml
  const router = await createRouter();
  assert.ok(router.config.routes["chat.default"]);
});

test("memory: the cache drops its oldest entries past its limit", () => {
  const entry = { content: "", inputTokens: 0, outputTokens: 0, upstreamModel: "", provider: "", model: "" };
  for (let i = 0; i <= 1000; i++) exactSet(`mem-${i}`, entry, 60_000);
  assert.equal(exactGet("mem-0"), null);
  assert.ok(exactGet("mem-1"));
  assert.ok(exactGet("mem-1000"));
});

test("memory: quota forgets idle callers, and rejected calls are not stored", () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    for (let i = 0; i < 500; i++) checkQuota(`idle-${i}`);
    for (let i = 0; i < 60; i++) assert.equal(checkQuota("busy"), true);
    for (let i = 0; i < 500; i++) assert.equal(checkQuota("busy"), false);
    assert.equal(hits.get("busy")!.length, 60);
    now += 61_000;
    assert.equal(checkQuota("busy"), true);
    assert.deepEqual([...hits.keys()], ["busy"]);
  } finally {
    Date.now = realNow;
  }
});

test("cache: one caller's answer is never served to another", async () => {
  // Only uncached replies carry _router.
  const cached = async (key: string) => {
    const res = await fetch(`${keyedBase}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "a", messages: user("cache per caller") }),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as any)._router === undefined;
  };
  assert.equal(await cached("k1"), false);
  assert.equal(await cached("k1"), true);
  assert.equal(await cached("k3"), false);
});
