import type { ChatMessage, ProviderResult } from "../types.js";
import { estimateTokens, fetchWithTimeout, type LLMProvider, type ProviderCallOpts } from "./base.js";

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ToolCallDelta = { index?: number; id?: string; function?: { name?: string; arguments?: string } };

// Generic OpenAI-compatible chat provider (OpenAI, Groq, Ollama/vLLM, etc.)
export class OpenAICompatibleProvider implements LLMProvider {
  constructor(
    public name: string,
    private baseUrl: string,
    private apiKey: string,
  ) {}

  get configured(): boolean { return !!this.apiKey || this.name === "ollama"; }

  private body(messages: ChatMessage[], upstreamModel: string, opts: ProviderCallOpts, stream: boolean): Record<string, unknown> {
    // OpenAI reasoning models reject max_tokens and can reject temperature, top_p and stop.
    // Hidden reasoning counts toward the limit, so only send one if asked to.
    const reasoning = this.name === "openai" && /^(o\d|gpt-[5-9])/.test(upstreamModel);
    const gptOss = this.name === "groq" && upstreamModel.startsWith("openai/gpt-oss"); // reasons too, but takes temperature
    return {
      model: upstreamModel,
      messages,
      ...(reasoning || gptOss ? { max_completion_tokens: opts.maxTokens } : { max_tokens: opts.maxTokens ?? 512 }),
      ...(reasoning ? {} : { temperature: opts.temperature ?? 0.7, top_p: opts.top_p, stop: opts.stop }),
      seed: opts.seed,
      // Chat Completions only allows tools on this model with reasoning off.
      ...(opts.tools && upstreamModel.startsWith("gpt-6-luna") ? { reasoning_effort: "none" } : {}),
      stream,
      ...(opts.tools ? { tools: opts.tools } : {}),
      ...(opts.tool_choice ? { tool_choice: opts.tool_choice } : {}),
      ...(opts.response_format ? { response_format: opts.response_format } : {}),
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    };
  }

  async chat(messages: ChatMessage[], upstreamModel: string, opts: ProviderCallOpts): Promise<ProviderResult> {
    if (!this.apiKey && this.name !== "mock") {
      // Allow empty key for local servers like Ollama.
      if (this.name !== "ollama") throw Object.assign(new Error(`${this.name}: missing API key`), { status: 401 });
    }
    const res = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(this.body(messages, upstreamModel, opts, false)),
      },
      opts.timeoutMs,
    );
    if (!res.ok) {
      const err = new Error(`${this.name} status ${res.status}`) as Error & { status: number };
      err.status = res.status;
      throw err;
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string; tool_calls?: unknown }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = json.choices?.[0];
    const content = choice?.message?.content || "";
    const inT = json.usage?.prompt_tokens ?? estimateTokens(messages.map((m) => m.content).join("\n"));
    const outT = json.usage?.completion_tokens ?? estimateTokens(content);
    return { content, inputTokens: inT, outputTokens: outT, upstreamModel, tool_calls: choice?.message?.tool_calls, finish_reason: choice?.finish_reason };
  }

  // Streams OpenAI-style SSE lines to onLine (raw `data: ...` lines, no trailing newline).
  // The upstream [DONE] is not forwarded; the caller ends its own stream.
  // Resolves with accumulated text + usage for cost/telemetry.
  async stream(
    messages: ChatMessage[],
    upstreamModel: string,
    opts: ProviderCallOpts,
    onLine: (line: string) => void,
  ): Promise<Omit<ProviderResult, "upstreamModel">> {
    if (!this.apiKey && this.name !== "ollama") throw Object.assign(new Error(`${this.name}: missing API key`), { status: 401 });
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 300_000);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        signal: c.signal,
        headers: {
          "content-type": "application/json",
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(this.body(messages, upstreamModel, opts, true)),
      });
      if (!res.ok || !res.body) throw Object.assign(new Error(`${this.name} stream status ${res.status}`), { status: res.status });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let content = "";
      const calls: ToolCall[] = [];
      let finish_reason: string | undefined;
      let inT = 0;
      let outT = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          const s = line.trim();
          if (!s.startsWith("data:")) continue;
          const payload = s.slice(5).trim();
          if (payload === "[DONE]") continue;
          onLine(s);
          try {
            const j = JSON.parse(payload) as {
              choices?: { delta?: { content?: string; tool_calls?: ToolCallDelta[] }; finish_reason?: string | null }[];
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const choice = j.choices?.[0];
            content += choice?.delta?.content || "";
            finish_reason = choice?.finish_reason ?? finish_reason;
            (choice?.delta?.tool_calls || []).forEach((d, i) => {
              const call = (calls[d.index ?? i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
              if (d.id) call.id = d.id;
              if (d.function?.name) call.function.name = d.function.name;
              call.function.arguments += d.function?.arguments || "";
            });
            if (j.usage) {
              inT = j.usage.prompt_tokens ?? inT;
              outT = j.usage.completion_tokens ?? outT;
            }
          } catch {
            // Non-JSON keepalive — already forwarded.
          }
        }
      }
      if (!inT) inT = estimateTokens(messages.map((m) => m.content).join("\n"));
      if (!outT) outT = estimateTokens(content);
      return { content, inputTokens: inT, outputTokens: outT, tool_calls: calls.length ? calls : undefined, finish_reason };
    } finally {
      clearTimeout(t);
    }
  }
}

export class MockProvider implements LLMProvider {
  name = "mock";
  configured = false; // stand-in for dev, never real traffic
  async chat(messages: ChatMessage[], upstreamModel: string, opts?: ProviderCallOpts): Promise<ProviderResult> {
    const last = messages.filter((m) => m.role === "user").pop()?.content || "";
    const toolNote = opts?.tools ? ` Tools: ${Array.isArray(opts.tools) ? opts.tools.length : 1} definition(s) passed through.` : "";
    const content = `[mock:${upstreamModel}] I received ${last.length} chars. Set a real provider key to call an upstream model.${toolNote}`;
    return { content, inputTokens: estimateTokens(last), outputTokens: estimateTokens(content), upstreamModel };
  }
}
