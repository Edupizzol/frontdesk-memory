import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { messageToText, type ModelRequest } from "@future-agi/omega-core";
import { installNetworkGuard, scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { createFrontDeskAgent, type FrontDeskAgent } from "../src/agent.ts";
import { createSampleApprovals } from "../src/approvals.ts";
import { profileInstructions, type BusinessProfile } from "../src/business-profile.ts";
import { loadBusinessProfiles } from "../src/business-profiles.ts";
import { Calendar } from "../src/calendar.ts";
import { CustomerMemory } from "../src/customer-memory.ts";
import { createSampleAgent } from "../src/sample-agent.ts";
import { createFrontDeskServer } from "../src/server.ts";

installNetworkGuard();

const PET_SHOP = "pet-shop";
const CLINIC = "dental-clinic";
const profiles = loadBusinessProfiles(fileURLToPath(new URL("../profiles/", import.meta.url)));
type CreateAgent = (memory: CustomerMemory, profile: BusinessProfile) => FrontDeskAgent;
const sampleAgent: CreateAgent = (memory) => createSampleAgent(memory);

async function open(t: TestContext, createAgent: CreateAgent = sampleAgent) {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-web-"));
  const errors: unknown[] = [];
  const server = createFrontDeskServer({
    businesses: profiles.map((profile) => {
      const memory = new CustomerMemory(join(dir, `${profile.id}.json`));
      return { id: profile.id, name: profile.name, memory, agent: createAgent(memory, profile), approvals: createSampleApprovals() };
    }),
    agentIsSample: createAgent === sampleAgent,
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

/** Talks to the pet shop unless a request names another business. */
async function visitor(url: string) {
  const state = (business: string, headers = {}) => fetch(`${url}/api/state?business=${business}`, { headers });
  const setCookie = (await state(PET_SHOP)).headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: url, Cookie: cookie, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(Array.isArray(body) || body === null ? body : { business: PET_SHOP, ...(body as object) }),
    });
  const say = async (message: string, chat = 1, business = PET_SHOP) => (await post("/api/messages", { business, chat, message })).json();
  const facts = async (business = PET_SHOP) => (await (await state(business, { Cookie: cookie })).json()).facts;
  const startChat = async (business = PET_SHOP) => (await (await post("/api/chats", { business })).json()).chat;
  return { setCookie, cookie, post, say, facts, startChat };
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
  await fetch(`${url}/api/state?business=${PET_SHOP}&customerId=${ana.cookie.split("=")[1]}`, { headers: { Cookie: bob.cookie } });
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
  assert.equal(await ana.startChat(), 1);
  assert.equal(await ana.startChat(), 1, "a chat without messages is reused");
  await ana.say("I live at 12 Palm Street", 1);
  assert.equal(await ana.startChat(), 2);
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
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'.*font-src 'self'/);
  for (const [file, type] of [["shape.js", "text/javascript; charset=utf-8"], ["schibsted-grotesk.woff2", "font/woff2"], ["preview.png", "image/png"]]) {
    const response = await fetch(`${url}/${file}`);
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get("content-type"), type);
  }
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
  assert.equal((await fetch(`${url}/api/state?business=${PET_SHOP}`)).status, 200);
});

test("a sample approval can be decided once", async (t) => {
  const { url } = await open(t);
  const owner = await visitor(url);
  const { sample, items } = await (await fetch(`${url}/api/approvals?business=${PET_SHOP}`)).json();
  assert.equal(sample, true);
  assert.equal((await fetch(`${url}/api/approvals`)).status, 400, "a business must be named");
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

test("a fact told to one business cannot be seen, recalled or erased through another", async (t) => {
  const { url } = await open(t);
  const ana = await visitor(url);
  await ana.say("I live at 12 Palm Street", 1, PET_SHOP);
  assert.deepEqual(await ana.facts(CLINIC), []);
  const answer = await ana.say("What do you remember about me?", 1, CLINIC);
  assert.deepEqual([answer.reply, answer.facts], ["I have nothing about you yet.", []]);

  await ana.say("I live at 80 Lake Avenue", 1, CLINIC);
  await ana.say("Forget everything", 1, CLINIC);
  await ana.say("My name is Ana", 1, CLINIC);
  const erased = await (await ana.post("/api/forget", { business: CLINIC, field: "everything" })).json();
  assert.deepEqual([erased.erased, erased.verified, erased.facts], [1, true, []]);
  assert.deepEqual((await ana.facts(PET_SHOP)).map((fact: any) => fact.value), ["12 Palm Street"]);
});

test("each business counts its own chats", async (t) => {
  const { url } = await open(t);
  const ana = await visitor(url);
  assert.equal(await ana.startChat(PET_SHOP), 1);
  await ana.say("hello", 1, PET_SHOP);
  assert.equal(await ana.startChat(PET_SHOP), 2);
  assert.equal(await ana.startChat(CLINIC), 1);
  assert.equal(await ana.startChat(PET_SHOP), 2, "coming back reuses the chat with no messages");
});

test("refuses a missing or unknown business everywhere and stores nothing", async (t) => {
  const { url, errors } = await open(t);
  const ana = await visitor(url);
  for (const business of [undefined, null, "", "bike-repair", "../pet-shop", "__proto__", 1, [PET_SHOP]]) {
    for (const [path, body] of [["/api/chats", {}], ["/api/messages", { chat: 1, message: "My name is Ana" }], ["/api/forget", { field: "name" }], ["/api/approvals", { id: "a1", decision: "approved" }]] as const) {
      const response = await ana.post(path, { ...body, business });
      assert.equal(response.status, 400, `${path} ${business}`);
      assert.match((await response.json()).error, /^Unknown business/);
    }
  }
  for (const query of ["", "?business=", "?business=bike-repair"]) {
    const response = await fetch(`${url}/api/state${query}`);
    assert.deepEqual([response.status, response.headers.get("set-cookie")], [400, null]);
  }
  for (const { id } of profiles) assert.deepEqual(await ana.facts(id), []);
  assert.deepEqual(errors, []);
});

test("the model gets the chosen business's services and rules, and only its facts", async (t) => {
  const models = new Map(profiles.map(({ id }) => [id, scriptedModel({
    turns: [{ toolCalls: [{ id: "call-1", name: "remember", arguments: { field: "name", value: `Ana of ${id}` } }] } as ScriptedTurn, "Saved.", "Hello."],
  })]));
  const customers = new Set<string>();
  const { url } = await open(t, (memory, profile) => {
    const agent = createFrontDeskAgent({ memory, businessName: profile.name, instructions: profileInstructions(profile), provider: models.get(profile.id)! });
    return { ...agent, reply: (input) => { customers.add(input.customerId); return agent.reply(input); } };
  });
  const ana = await visitor(url);
  const promptOf = async (business: string) => {
    await ana.say("I am Ana", 1, business);
    await ana.say("What do you offer?", 1, business);
    return models.get(business)!.requests.at(-1)!.messages.map((message) => messageToText(message)).join("\n");
  };
  const [shop, clinic] = [await promptOf(PET_SHOP), await promptOf(CLINIC)];
  assert.match(shop, /Button and Biscuit Pet Shop[^]*Bath and haircut \(90 min\)[^]*Not available: out-of-hours[^]*Ana of pet-shop/);
  assert.doesNotMatch(shop, /Cleaning|Ana of dental-clinic/);
  assert.match(clinic, /Paper Lantern Dental Clinic[^]*Cleaning \(40 min\)[^]*exam results[^]*Ana of dental-clinic/);
  assert.doesNotMatch(clinic, /haircut|Ana of pet-shop/);
  assert.equal(customers.size, 1, "the business does not change the customer id");
});

for (const kind of ["real", "sample"] as const) {
  test(`erasing everything on the page removes past appointments and keeps upcoming ones (${kind} agent)`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "frontdesk-web-calendar-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = { now: Date.parse("2027-01-05T08:00:00-03:00") }; // A Tuesday.
    const calendars = new Map<string, Calendar>();
    const { url } = await open(t, (memory, profile) => {
      const calendar = new Calendar(profile, join(dir, `${profile.id}.json`), () => clock.now);
      calendars.set(profile.id, calendar);
      if (kind === "sample") return createSampleAgent(memory, calendar);
      return createFrontDeskAgent({ memory, calendar, businessName: profile.name, provider: scriptedModel({ turns: ["unused"] }) });
    });
    const ana = await visitor(url);
    const customerId = `visitor-${createHash("sha256").update(ana.cookie.split("=")[1]!).digest("hex")}`;
    for (const calendar of calendars.values()) {
      const service = calendar.services[0]!.id;
      assert.equal(calendar.book(customerId, service, "2027-01-05", "10:00").status, "booked");
      assert.equal(calendar.book(customerId, service, "2027-01-06", "10:00").status, "booked");
    }
    clock.now = Date.parse("2027-01-05T18:00:00-03:00");
    assert.equal((await ana.post("/api/forget", { field: "everything" })).status, 200);
    const stored = (id: string) => calendars.get(id)!.forgetPast(customerId);
    assert.equal(stored(PET_SHOP), 0, "the past appointment was already erased");
    assert.equal(stored(CLINIC), 1, "the other business was not touched");
    assert.deepEqual(calendars.get(PET_SHOP)!.upcoming(customerId).map(({ date }) => date), ["2027-01-06"]);
  });
}
