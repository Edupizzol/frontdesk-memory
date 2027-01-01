import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFrontDeskAgent } from "../src/agent.ts";
import { createSampleApprovals } from "../src/approvals.ts";
import { CustomerMemory } from "../src/customer-memory.ts";
import { createPatientFetch } from "../src/rate-limit.ts";
import { createFrontDeskServer } from "../src/server.ts";

/** The parts of a real answer from Gemini, captured on 1 January 2027, that decide what to do. */
const refusal = (retryDelay: string, per = "Minute") => new Response(JSON.stringify([{
  error: {
    code: 429,
    message: "You exceeded your current quota, please check your plan and billing details.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: `GenerateRequestsPer${per}PerProjectPerModel-FreeTier`, quotaValue: "15" }] },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
    ],
  },
}], null, 2), { status: 429 });

const stream = (delta: object) =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", ...delta }, finish_reason: "stop", index: 0 }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } });

/** Answers requests to Gemini from a list. Only requests to this machine reach the network. */
function gemini(t: TestContext, answers: (() => Response)[]) {
  const real = globalThis.fetch;
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    if (String(input).startsWith("http://127.0.0.1:")) return real(input, init);
    sent.push(String(init?.body));
    const answer = answers.shift();
    assert.ok(answer, "one request too many");
    return answer();
  });
  return sent;
}

async function askThrough(answers: (() => Response)[], t: TestContext) {
  const sent = gemini(t, answers);
  const waits: number[] = [];
  const response = await createPatientFetch(async (ms) => waits.push(ms))("https://gemini.example", { method: "POST", body: "question" });
  return { status: response.status, body: await response.text(), sent, waits };
}

const between = (ms: number, low: number, high: number) => assert.ok(ms >= low && ms <= high, `${ms} is not between ${low} and ${high}`);

test("waits as long as Gemini asks and sends the same request again", async (t) => {
  const { status, body, sent, waits } = await askThrough([() => refusal("3.5s"), () => refusal("10s"), () => new Response("answer")], t);
  assert.deepEqual([status, body, sent], [200, "answer", ["question", "question", "question"]]);
  between(waits[0]!, 4500, 5500);
  between(waits[1]!, 11_000, 12_000);
});

test("gives the refusal back when waiting would take too long or not help", async (t) => {
  for (const [name, answers, expected] of [
    ["one long wait", [() => refusal("70s")], 0],
    ["waits that add up", [() => refusal("59s"), () => refusal("20s")], 1],
    ["the limit per day", [() => refusal("5s", "Day")], 0],
    ["no time given", [() => new Response("no", { status: 429 })], 0],
  ] as const) {
    await t.test(name, async (t) => {
      const { status, body, waits } = await askThrough([...answers], t);
      assert.equal(status, 429);
      assert.ok(body, "the body can still be read");
      assert.equal(waits.length, expected);
    });
  }
});

/** The real agent and server, with only Gemini replaced. */
async function open(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-limit-"));
  const key = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "not-a-real-key";
  const memory = new CustomerMemory(join(dir, "memory.json"));
  const agent = createFrontDeskAgent({ memory, businessName: "Happy Paws" });
  const server = createFrontDeskServer({
    businesses: [{ id: "shop", name: "Happy Paws", memory, agent }], agentIsSample: false, approvals: createSampleApprovals(), logError: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    if (key === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = key;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = (await fetch(`${url}/api/state?business=shop`)).headers.get("set-cookie")!.split(";")[0]!;
  return async (message: string) => {
    const response = await fetch(`${url}/api/messages`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: url, Cookie: cookie }, body: JSON.stringify({ business: "shop", chat: 1, message }),
    });
    return { status: response.status, ...(await response.json()) };
  };
}

test("a limit reached between two model calls delays the reply and runs the tool once", async (t) => {
  const remember = { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "remember", arguments: '{"field":"name","value":"Ana"}' } }] };
  const sent = gemini(t, [() => stream(remember), () => refusal("0s"), () => stream({ content: "Hello, Ana." })]);
  const say = await open(t);
  const { status, reply, facts } = await say("I'm Ana");
  assert.deepEqual([status, reply, facts.map(({ value }: any) => value)], [200, "Hello, Ana.", ["Ana"]]);
  assert.equal(sent.length, 3);
  assert.equal(sent[1], sent[2], "the refused request is repeated, not the whole turn");
});

test("the customer is told that the front desk is busy, or done for today", async (t) => {
  gemini(t, [() => refusal("70s"), () => refusal("59s", "Day")]);
  const say = await open(t);
  assert.deepEqual(await say("Hi"), { status: 503, error: "The front desk is very busy right now. Please try again in a minute." });
  assert.deepEqual(await say("Hi"), { status: 503, error: "The front desk has answered all it can for today. Please try again tomorrow." });
});
