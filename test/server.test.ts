import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { messageToText, type ModelRequest } from "@future-agi/omega-core";
import { scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { createFrontDeskAgent, type FrontDeskAgent } from "../src/agent.ts";
import { createSampleApprovals } from "../src/approvals.ts";
import { createSampleProfiles } from "../src/business-profiles.ts";
import { CustomerMemory } from "../src/customer-memory.ts";
import { createSampleAgent } from "../src/sample-agent.ts";
import { createFrontDeskServer } from "../src/server.ts";

async function open(t: TestContext, createAgent: (memory: CustomerMemory) => FrontDeskAgent = createSampleAgent) {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-web-"));
  const memory = new CustomerMemory(join(dir, "memory.json"));
  const errors: unknown[] = [];
  const server = createFrontDeskServer({
    memory,
    agent: createAgent(memory),
    agentIsSample: createAgent === createSampleAgent,
    profiles: createSampleProfiles(),
    approvals: createSampleApprovals(),
    logError: (error) => errors.push(error),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, errors };
}

async function visitor(url: string) {
  const first = await fetch(`${url}/api/state`);
  const setCookie = first.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url, Cookie: cookie, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const say = async (message: string, chat = 1) => (await post("/api/messages", { chat, message })).json();
  const facts = async () => (await (await fetch(`${url}/api/state`, { headers: { Cookie: cookie } })).json()).facts;
  return { setCookie, cookie, post, say, facts };
}

/** fetch tidies the path before sending it, so traversal needs a raw request. */
function rawGet(url: string, path: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    request({ hostname, port, path }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk)).on("end", () => resolve({ status: res.statusCode!, body }));
    }).on("error", reject).end();
  });
}

test("visitors cannot read or erase each other's memory", async (t) => {
  const { url } = await open(t);
  const [ana, bob] = [await visitor(url), await visitor(url)];
  assert.match(ana.setCookie, /^frontdesk_visitor=[\w-]{43}; HttpOnly; SameSite=Strict/);
  assert.notEqual(ana.cookie, bob.cookie);
  await ana.say("I live at 12 Palm Street");
  assert.deepEqual(await bob.facts(), []);

  // Naming another customer in the body or the address has no effect.
  await bob.post("/api/forget", { field: "everything", customerId: ana.cookie.split("=")[1] });
  await fetch(`${url}/api/state?customerId=${ana.cookie.split("=")[1]}`, { headers: { Cookie: bob.cookie } });
  assert.equal((await ana.facts())[0].value, "12 Palm Street");
});

test("agents get an id that is not the cookie, and chats never collide between visitors", async (t) => {
  const seen: { customerId: string; chatId: string }[] = [];
  const { url } = await open(t, (memory) => ({ ...createSampleAgent(memory), reply: async (input) => { seen.push(input); return { text: "ok" }; } }));
  const [ana, bob] = [await visitor(url), await visitor(url)];
  await ana.say("hello");
  await bob.say("hello");
  assert.notEqual(seen[0]!.chatId, seen[1]!.chatId);
  assert.ok(!seen[0]!.customerId.includes(ana.cookie.split("=")[1]!));
});

test("a fact shows its chat, a change replaces it, and a new chat gets a new number", async (t) => {
  const { url } = await open(t);
  const ana = await visitor(url);
  const startChat = async () => (await (await ana.post("/api/chats", {})).json()).chat;
  assert.equal(await startChat(), 1);
  assert.equal(await startChat(), 1, "a chat without messages is reused");
  await ana.say("I live at 12 Palm Street", 1);
  assert.equal(await startChat(), 2);
  const { facts } = await ana.say("I moved to 80 Lake Avenue", 2);
  assert.deepEqual(facts.map((fact: any) => [fact.field, fact.value, fact.chat]), [["address", "80 Lake Avenue", 2]]);
});

test("erases one fact, then everything", async (t) => {
  const { url } = await open(t);
  const ana = await visitor(url);
  for (const message of ["My name is Ana", "I live at 12 Palm Street", "I moved to 80 Lake Avenue", "I prefer mornings"]) await ana.say(message);
  const one = await (await ana.post("/api/forget", { field: "address" })).json();
  assert.deepEqual([one.erased, one.verified], [2, true]);
  assert.deepEqual(one.facts.map((fact: any) => fact.field).sort(), ["name", "preferred_time"]);
  const all = await (await ana.post("/api/forget", { field: "everything" })).json();
  assert.deepEqual([all.verified, all.facts], [true, []]);
  assert.deepEqual(await ana.facts(), []);
  assert.equal((await ana.post("/api/forget", { field: "diagnosis" })).status, 400);
});

test("refuses oversized and malformed bodies and keeps working", async (t) => {
  const { url, errors } = await open(t);
  const ana = await visitor(url);
  assert.equal((await ana.post("/api/messages", { chat: 1, message: "x".repeat(9000) })).status, 413);
  for (const body of ["{", "null", "[]", "", { chat: 1 }, { chat: 1, message: " " }, { chat: "1", message: "hi" }, { chat: 1, message: "x".repeat(1001) }]) {
    assert.equal((await ana.post("/api/messages", body)).status, 400, JSON.stringify(body));
  }
  assert.match((await ana.say("My name is Ana")).reply, /Ana/);
  assert.deepEqual(errors, []);
});

test("refuses writes from other sites, without JSON or without a visitor cookie", async (t) => {
  const { url } = await open(t);
  const ana = await visitor(url);
  const body = { field: "everything" };
  assert.equal((await ana.post("/api/forget", body, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await ana.post("/api/forget", body, { Origin: "null" })).status, 403);
  assert.equal((await ana.post("/api/forget", body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await ana.post("/api/forget", body, { Cookie: "frontdesk_visitor=ana" })).status, 401);
});

test("serves only the files in public", async (t) => {
  const { url } = await open(t);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/..\\package.json", "//etc/passwd", "/../src/server.ts", "/%", "/%00"]) {
    const { status, body } = await rawGet(url, path);
    assert.equal(status, 404, path);
    assert.doesNotMatch(body, /frontdesk-memory|root:/);
  }
});

test("an agent failure gives a plain message and leaks nothing", async (t) => {
  const { url, errors } = await open(t, (memory) => ({ ...createSampleAgent(memory), reply: async () => { throw new Error("secret key sk-123 rejected"); } }));
  const ana = await visitor(url);
  const response = await ana.post("/api/messages", { chat: 1, message: "hello" });
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /sk-123|secret/);
  assert.equal(errors.length, 1);
  assert.equal((await fetch(`${url}/api/state`)).status, 200);
});

test("a sample approval can be decided once", async (t) => {
  const { url } = await open(t);
  const owner = await visitor(url);
  const { sample, items } = await (await fetch(`${url}/api/approvals`)).json();
  assert.equal(sample, true);
  const decision = { id: items[0].id, decision: "approved" };
  assert.equal((await owner.post("/api/approvals", decision)).status, 200);
  assert.equal((await owner.post("/api/approvals", decision)).status, 409);
});

test("a fact erased with the button is not sent to the model again through the chat history", async (t) => {
  const requests: string[] = [];
  const turn = (reply: string): ScriptedTurn => (request: ModelRequest) => {
    requests.push(request.messages.map((message) => messageToText(message)).join("\n"));
    return reply;
  };
  const saveAddress = {
    toolCalls: [{ id: "call-1", name: "remember", arguments: { field: "address", value: "12 Palm Street" } }],
  } as ScriptedTurn;
  const provider = scriptedModel({ turns: [saveAddress, turn("Saved."), turn("It is 12 Palm Street."), turn("I don't know.")] });
  const { url } = await open(t, (memory) => createFrontDeskAgent({ memory, businessName: "Happy Paws", provider }));
  const ana = await visitor(url);
  await ana.say("I live at 12 Palm Street");
  await ana.say("Where do I live?");
  assert.match(requests.at(-1)!, /12 Palm Street/, "control: the model sees the address before it is erased");
  const erased = await (await ana.post("/api/forget", { field: "address" })).json();
  assert.deepEqual([erased.erased, erased.verified], [1, true]);
  assert.equal((await ana.say("Where do I live?")).reply, "I don't know.");
  assert.doesNotMatch(requests.at(-1)!, /Palm Street/);
});
