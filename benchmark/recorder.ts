// Watches every request to the model: paces it, counts it, and notes its token usage as the API reported it.
import { setTimeout as delay } from "node:timers/promises";

export interface RequestRecord {
  at: string;
  /** What the request was for, such as "held-1/front-desk". */
  unit: string;
  /** HTTP status, or 0 when no answer arrived. */
  status: number;
  inputTokens: number;
  /** Includes thinking tokens, when there are any. */
  outputTokens: number;
}

export interface ToolCallRecord {
  name: string;
  /** The JSON text the model wrote. */
  args: string;
}

/** One piece of a streamed answer. Omega talks to Gemini through its OpenAI-compatible address. */
interface Chunk {
  choices?: { delta?: { tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[];
  usage?: { prompt_tokens?: number; total_tokens?: number };
}

export class Recorder {
  readonly requests: RequestRecord[] = [];
  unit = "";
  /** Since the last call to `startMessage`. Request bodies hold no key: Gemini gets it in a header. */
  bodies: string[] = [];
  toolCalls: ToolCallRecord[] = [];
  /** The last request got no answer that could be read. */
  lastFailed = false;
  /** Set once a refusal is about the limit per day, which waiting a minute does not lift. */
  daySpent?: string;
  readonly #inner: typeof fetch;
  readonly #gapMs: number;
  readonly #maxRequests: number;
  #lastStart = 0;

  constructor(inner: typeof fetch, gapMs: number, maxRequests = Infinity) {
    this.#inner = inner;
    this.#gapMs = gapMs;
    this.#maxRequests = maxRequests;
  }

  startMessage(): void {
    this.bodies = [];
    this.toolCalls = [];
    this.lastFailed = false;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    this.lastFailed = true;
    if (this.requests.length >= this.#maxRequests) throw new Error("The request budget is spent");
    if (typeof init?.body === "string" && init.body.split('"role":"system"').length > 2) {
      throw new Error("Gemini would ignore all but the last system message"); // see withOneSystemMessage
    }
    const wait = this.#lastStart + this.#gapMs - Date.now();
    if (wait > 0) await delay(wait);
    this.#lastStart = Date.now();

    const record: RequestRecord = { at: new Date().toISOString(), unit: this.unit, status: 0, inputTokens: 0, outputTokens: 0 };
    this.requests.push(record);
    if (typeof init?.body === "string") this.bodies.push(init.body);
    const response = await this.#inner(input, init);
    record.status = response.status;
    const text = await response.clone().text();
    if (!response.ok) {
      if (/"quotaId":\s*"[^"]*PerDay/.test(text)) {
        this.daySpent = `the limit per day is spent (${/"quotaValue":\s*"(\d+)"/.exec(text)?.[1] ?? "unknown"} requests)`;
      }
      return response;
    }
    for (const { choices, usage } of parseChunks(text)) {
      // Each piece repeats the running totals, so the last one counts.
      if (usage) {
        record.inputTokens = usage.prompt_tokens ?? 0;
        record.outputTokens = (usage.total_tokens ?? 0) - record.inputTokens;
      }
      for (const { function: call } of choices?.[0]?.delta?.tool_calls ?? []) {
        // Only the first piece of a call has the name.
        if (call?.name) this.toolCalls.push({ name: call.name, args: call.arguments ?? "" });
        else if (this.toolCalls.length) this.toolCalls.at(-1)!.args += call?.arguments ?? "";
      }
    }
    this.lastFailed = false;
    return response;
  };
}

function parseChunks(text: string): Chunk[] {
  const data = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  if (!data.length) throw new Error("The model's answer is not a stream of events");
  return data.filter((line) => line !== "[DONE]").map((line) => JSON.parse(line));
}
