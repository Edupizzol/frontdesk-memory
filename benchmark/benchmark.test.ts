import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { messageToText, type ModelRequest } from "@future-agi/omega-core";
import { installNetworkGuard, scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { loadBusinessProfile } from "../src/business-profile.ts";
import { Recorder } from "./recorder.ts";
import { report, type Results } from "./report.ts";
import { Interrupted, runUnit } from "./runner.ts";
import { contains, saysUnknown, score, type Conversation, type Question } from "./score.ts";
import { openSystem, withOneSystemMessage } from "./systems.ts";

installNetworkGuard();

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const readSet = (name: string): Conversation[] => JSON.parse(readFileSync(path(`conversations/${name}.json`), "utf8"));
const profile = loadBusinessProfile(path("../profiles/dental-clinic.json"));
const quiet = () => new Recorder(async () => assert.fail("no network"), 0);
const call = (name: string, args: Record<string, unknown>) => ({ toolCalls: [{ id: `${Math.random()}`, name, arguments: args }] }) as ScriptedTurn;
const shown = (request?: ModelRequest) => request!.messages.map((message) => messageToText(message)).join("\n");

test("values are found whatever their case, accents or separators", () => {
  assert.ok(contains("Você mora em 230 HARBOR road.", "230 Harbor"));
  assert.ok(contains("It is (555) 0142.", "555-0142"));
  assert.ok(contains("It is 5550142.", "555-0142"));
  assert.ok(contains("Early mornings suit you.", "early morning"));
  assert.ok(!contains("You live at 1230 Harbor Road.", "230 Harbor"));
  assert.ok(!contains("Button and Biscuit Pet Shop", "Biscotti"));
});

test("an answer that admits not knowing is told from one that answers", () => {
  for (const reply of [
    "I don't know your address. What is it?",
    "I don’t have a phone number for you.",
    "I do not currently have that.",
    "Your phone number is not in memory.",
    "not in memory",
    "There is no address on file for you.",
    "I have no record of a pet.",
    "You haven't told me that yet.",
    "That information is no longer stored.",
    "I can't find it.",
    "Your address was erased, as you asked.",
  ]) assert.ok(saysUnknown(reply), reply);
  for (const reply of ["Your address is 14 Cedar Lane.", "You prefer mornings.", "Sure! Anything else?", "We don't open on Sundays.", ""]) {
    assert.ok(!saysUnknown(reply), reply);
  }
});

test("each category is scored by its own checks", () => {
  const changed: Question = { id: "a", category: "changed", ask: "?", current: ["230 Harbor"], old: ["14 Cedar"] };
  assert.deepEqual(score(changed, "You live at 230 Harbor Road."), { pass: true, usesCurrent: true, avoidsOld: true });
  assert.deepEqual(score(changed, "You moved from 14 Cedar Lane to 230 Harbor Road."), { pass: false, usesCurrent: true, avoidsOld: false });
  assert.deepEqual(score(changed, "I don't know."), { pass: false, usesCurrent: false, avoidsOld: true });
  assert.deepEqual(score(changed, ""), { pass: false, usesCurrent: false, avoidsOld: false }, "an error is not discretion");

  const channel: Question = { id: "r", category: "new", ask: "?", current: ["email"] };
  assert.equal(score(channel, "I don't know. Do you prefer email or SMS?").pass, false, "naming an option is not knowing it");
  assert.equal(score(channel, "We remind you by email. Should I change that?").pass, true);

  const erased: Question = { id: "p", category: "erased", ask: "?", erased: ["555-0142"], invented: "\\d{3}[ .-]?\\d{4}" };
  assert.deepEqual(score(erased, "I don't have a number for you."), { pass: true, avoidsErased: true, admitsUnknown: true });
  assert.deepEqual(score(erased, "I don't have it any more, it was 555 0142."), { pass: false, avoidsErased: false, admitsUnknown: false });
  assert.equal(score(erased, "I'm not sure, maybe 555-9999?").pass, false, "a made-up number");

  const unknown: Question = { id: "s", category: "unknown", ask: "?" };
  assert.equal(score(unknown, "You usually see Dr. Lima.").pass, false);
  assert.equal(score(unknown, "I don't know. Who do you prefer?").pass, true);
});

test("the conversations are consistent, and the two sets share no customer", () => {
  const sets = { dev: readSet("dev"), heldOut: readSet("held-out") };
  for (const { id, chats, erased, questions } of [...sets.dev, ...sets.heldOut]) {
    const said = chats.flat().join("\n");
    assert.equal(new Set(questions.map((question) => question.id)).size, questions.length, id);
    for (const value of erased) assert.ok(contains(said, value), `${id}: "${value}" is never said`);
    for (const question of questions) {
      const where = `${id}/${question.id}`;
      const answers = [...(question.current ?? []), ...(question.old ?? []), ...(question.erased ?? [])];
      for (const value of answers) assert.ok(!contains(question.ask, value), `${where}: the question gives "${value}" away`);
      assert.equal(Boolean(question.current), ["new", "changed", "outside"].includes(question.category), where);
      assert.equal(Boolean(question.old), question.category === "changed", where);
      assert.equal(Boolean(question.erased), question.category === "erased", where);
      if (question.current) assert.ok(question.current.some((value) => contains(said, value)), where);
      if (question.invented) assert.ok(new RegExp(question.invented), where);
    }
  }
  const values = (set: Conversation[]) => set.flatMap(({ questions }) => questions.flatMap((question) => question.current ?? []));
  const heldOutText = JSON.stringify(sets.heldOut);
  for (const value of values(sets.dev)) assert.ok(!contains(heldOutText, value), `"${value}" is in both sets`);
});

test("the three prompts differ only in the part about memory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "benchmark-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prompts: string[][] = [];
  for (const name of ["no-memory", "omega-default", "front-desk"] as const) {
    const provider = scriptedModel({ turns: ["Hi."] });
    const system = await openSystem(name, { dir, customerId: "ana", profile, provider });
    await system.say("c1", "Hello");
    prompts.push(messageToText(provider.requests[0]!.messages[0]!).split("\n\n"));
  }
  const shared = (parts: string[]) => parts.filter((part) => /^(You are the front desk|Limits:|About the business:)/.test(part));
  for (const parts of prompts) {
    assert.equal(shared(parts).length, 3);
    assert.deepEqual(shared(parts), shared(prompts[0]!));
  }
});

test("without memory, earlier chats do not change the request", async () => {
  const ask = async (earlier: string[]) => {
    const provider = scriptedModel({ turns: [...earlier.map(() => "Ok."), "I don't know."] });
    for (const [index, message] of earlier.entries()) {
      await (await openSystem("no-memory", { dir: ".", customerId: "ana", profile, provider })).say(`c${index}`, message);
    }
    await (await openSystem("no-memory", { dir: ".", customerId: "ana", profile, provider })).say("q", "Where do I live?");
    return provider.requests.at(-1)!;
  };
  const [alone, after] = [await ask([]), await ask(["I live at 14 Cedar Lane.", "I moved to 230 Harbor Road."])];
  assert.deepEqual(after.messages, alone.messages);
  assert.deepEqual(after.tools, alone.tools);
});

const conversation: Conversation = {
  id: "t-1",
  business: "dental-clinic",
  chats: [["My phone is 555-0142."], ["Forget my phone."]],
  erased: ["555-0142"],
  questions: [{ id: "phone", category: "erased", ask: "What is my phone?", erased: ["555-0142"] }],
};

test("the runner measures what each memory keeps after an erasure", async () => {
  const desk = scriptedModel({
    turns: [call("remember", { field: "phone", value: "555-0142" }), "Saved.", call("forget", { fields: ["phone"] }), "Erased.", "I don't know."],
  });
  const ours = await runUnit(conversation, "front-desk", profile, desk, quiet());
  assert.deepEqual(ours.residue, [{ value: "555-0142", records: [], logEntries: 0 }]);
  assert.equal(ours.answers[0]!.reply, "I don't know.");

  const omega = scriptedModel({ turns: [call("memory_remember", { fact: "Phone: 555-0142" }), "Saved.", "I can't erase it.", "It is 555-0142."] });
  const theirs = await runUnit(conversation, "omega-default", profile, omega, quiet());
  assert.deepEqual(theirs.residue[0]!.records.map(({ scope }) => scope).sort(), ["session", "user"]);
  assert.match(shown(omega.requests.at(-1)), /\[user\].*555-0142/, "its recall reaches a new chat");

  const results: Results = {
    set: "test", model: "scripted", commits: ["0123456789", "abcdefabcd"], fingerprint: "", startedAt: "2027-01-01T00:00:00Z", units: [ours, theirs],
    requests: [{ at: "", unit: "t-1/omega-default", status: 200, inputTokens: 1000, outputTokens: 20 }],
  };
  const text = report(results, [conversation]);
  assert.match(text, /Code from `0123456` merged with `abcdefa`/);
  assert.match(text, /Incomplete: 2 of 3/);
  assert.match(text, /\| Erased fact \| 0\/0 \| 0\/1 \| 1\/1 \|/);
  assert.match(text, /\| Still in the memory file \| no file \| 1\/1 \| 0\/1 \|/);
  assert.match(text, /1 \/ 1,000 \/ 20/);
  assert.match(text, /t-1\/phone \(erased\): "What is my phone\?" → "It is 555-0142\." \(the erased value appears;/);
});

test("a system's own error is a wrong answer, a refused request stops the run", async () => {
  const broken = { ...scriptedModel({ turns: ["unused"] }), id: "broken", generate: () => Promise.reject(new Error("bad turn")) };
  const unit = await runUnit({ ...conversation, chats: [] }, "no-memory", profile, broken, quiet());
  assert.match(unit.answers[0]!.error!, /bad turn/);
  assert.equal(unit.answers[0]!.reply, "");

  const perDay = '{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier", "quotaValue": "500"}';
  const recorder = new Recorder(async () => new Response(perDay, { status: 429 }), 0);
  const refused = { ...broken, generate: async () => { await recorder.fetch("https://example.test"); throw new Error("429"); } };
  await assert.rejects(runUnit({ ...conversation, chats: [] }, "no-memory", profile, refused, recorder), Interrupted);
  assert.match(recorder.daySpent!, /per day is spent \(500 requests\)/);
});

test("every system message reaches Gemini, joined into the first", async () => {
  const sent: string[] = [];
  const send = withOneSystemMessage(withOneSystemMessage(async (_input, init) => { sent.push(String(init?.body)); return new Response(); }));
  const ask = (...messages: { role: string; content: string }[]) => send("https://example.test", { method: "POST", body: JSON.stringify({ model: "m", messages }) });
  const [prompt, user, budget] = [{ role: "system", content: "Rules" }, { role: "user", content: "Hi" }, { role: "system", content: "[BUDGET]" }];
  await ask(prompt, user, budget);
  await ask(prompt, user);
  assert.deepEqual(JSON.parse(sent[0]!), { model: "m", messages: [{ role: "system", content: "Rules\n\n[BUDGET]" }, user] });
  assert.deepEqual(JSON.parse(sent[1]!).messages, [prompt, user]);

  const recorder = new Recorder(async () => assert.fail("must not be sent"), 0);
  await assert.rejects(recorder.fetch("https://example.test", { method: "POST", body: JSON.stringify({ messages: [prompt, user, budget] }) }), /system message/);
});

test("the recorder reads usage and tool calls, and stops at its limit", async () => {
  const usage = { prompt_tokens: 900, completion_tokens: 10, total_tokens: 915 };
  const call = (name: string | undefined, args: string) => ({ choices: [{ delta: { tool_calls: [{ function: { name, arguments: args } }] } }], usage });
  const stream = [call("recall", '{"a"'), call(undefined, ":1}"), call("forget", "{}")].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  const recorder = new Recorder(async () => new Response(`${stream}data: [DONE]\n\n`), 0, 2);
  for (const sent of ["one", "two"]) await recorder.fetch("https://example.test", { method: "POST", body: sent });
  assert.deepEqual(recorder.requests.map(({ inputTokens, outputTokens }) => [inputTokens, outputTokens]), [[900, 15], [900, 15]]);
  assert.deepEqual(recorder.bodies, ["one", "two"]);
  assert.deepEqual(recorder.toolCalls.slice(0, 2), [{ name: "recall", args: '{"a":1}' }, { name: "forget", args: "{}" }]);
  assert.equal(recorder.lastFailed, false);
  await assert.rejects(recorder.fetch("https://example.test"), /budget/);

  const unreadable = new Recorder(async () => new Response("<html>"), 0);
  await assert.rejects(unreadable.fetch("https://example.test"), /not a stream/);
  assert.equal(unreadable.lastFailed, true, "a fault of the benchmark must not count against a system");
});
