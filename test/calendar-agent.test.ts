import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { messageToText, type ModelRequest } from "@future-agi/omega-core";
import { installNetworkGuard, scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { createFrontDeskAgent } from "../src/agent.ts";
import { loadBusinessProfile, profileInstructions } from "../src/business-profile.ts";
import { namesTime } from "../src/calendar-tools.ts";
import { Calendar } from "../src/calendar.ts";
import { CustomerMemory } from "../src/customer-memory.ts";

installNetworkGuard();

const clinic = loadBusinessProfile(fileURLToPath(new URL("../profiles/dental-clinic.json", import.meta.url)));
const TUESDAY = "2027-01-05";

const call = (name: string, args: Record<string, unknown>) => ({ id: `${name}-${Math.random()}`, name, arguments: args });
const calls = (...toolCalls: ReturnType<typeof call>[]) => ({ toolCalls }) as ScriptedTurn;
const book = (date: string, time: string, more = {}) => calls(call("book", { service: "cleaning", date, time, ...more }));
const findSlots = (date: string, more = {}) => calls(call("find_slots", { service: "cleaning", date, ...more }));

const shown = (request?: ModelRequest) => request!.messages.map((message) => messageToText(message)).join("\n");
const promptOf = (request?: ModelRequest) => messageToText(request!.messages[0]!);
/** Repeats the last tool result as the reply, so a test can read what the model was told. */
const echo: ScriptedTurn = (request) => messageToText(request.messages.filter(({ role }) => role === "tool").at(-1)!);

function setup(t: TestContext, turns: ScriptedTurn[], profile = clinic) {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-booking-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const memory = new CustomerMemory(join(dir, "memory.json"));
  const clock = { now: Date.parse("2027-01-04T10:07:00-03:00") }; // A Monday.
  const calendar = new Calendar(profile, join(dir, "calendar.json"), () => clock.now);
  const model = scriptedModel({ turns });
  const agent = createFrontDeskAgent({ memory, calendar, businessName: profile.name, instructions: profileInstructions(profile), provider: model });
  const say = async (customerId: string, chatId: string, message: string) => (await agent.reply({ customerId, chatId, message })).text;
  return { memory, calendar, clock, model, agent, say };
}

const times = (calendar: Calendar, customerId: string) => calendar.upcoming(customerId).map(({ date, time }) => `${date} ${time}`);

test("a returning customer books a slot that matches the saved preference, and nobody else can take it", async (t) => {
  const { memory, calendar, model, say } = setup(t, [
    // Reads the preference from the prompt, as the model would.
    (request) => {
      assert.match(promptOf(request), /"preferred_time":"afternoons, after 3pm"/);
      assert.match(promptOf(request), /Now: Mon 2027-01-04 10:07\. Next days: Tue 01-05, /);
      return findSlots(TUESDAY, { earliest: "15:00" }) as any;
    },
    echo,
    book(TUESDAY, "15:40"), echo,
    book(TUESDAY, "15:40"), echo,
  ]);
  await memory.remember("ana", "preferred_time", "afternoons, after 3pm", "last-year");

  assert.deepEqual(JSON.parse(await say("ana", "c1", "I need a cleaning tomorrow")), {
    any_start: { "Tue 2027-01-05": ["15:00-17:20"] }, suggestions: { "Tue 2027-01-05": ["15:00", "15:40", "16:20", "17:00"] },
  });
  assert.deepEqual(JSON.parse(await say("ana", "c1", "The second one")), {
    status: "booked", appointment: "Cleaning, Tue 2027-01-05 15:40-16:20",
  });
  const refused = await say("bob", "c2", "Cleaning tomorrow at 15:40");
  assert.deepEqual(JSON.parse(refused), { status: "taken", free_that_day: { "Tue 2027-01-05": ["16:20", "17:00"] } });
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 15:40"]);
  assert.deepEqual(times(calendar, "bob"), []);
  assert.equal(model.calls, 6);
});

test("two customers asking at the same moment get one booking", async (t) => {
  const reply: ScriptedTurn = (request) =>
    (request.messages.some(({ role }) => role === "tool") ? (echo as Function)(request) : book(TUESDAY, "09:00"));
  const { calendar, say } = setup(t, [reply, reply, reply, reply]);
  const replies = await Promise.all([say("ana", "c1", "Cleaning at 9"), say("bob", "c2", "Cleaning at 9")]);
  assert.deepEqual(replies.map((text) => JSON.parse(text).status).sort(), ["booked", "taken"]);
  assert.equal(calendar.upcoming("ana").length + calendar.upcoming("bob").length, 1);
});

test("the model cannot reach another customer's appointment", async (t) => {
  let id = "";
  const { calendar, model, say } = setup(t, [
    () => calls(call("cancel", { id }), call("reschedule", { id, date: TUESDAY, time: "15:00" }), call("cancel", { id, customerId: "ana" })) as any,
    "No.",
  ]);
  calendar.book("ana", "cleaning", TUESDAY, "10:00");
  id = calendar.upcoming("ana")[0]!.id;
  await say("bob", "c1", `Cancel ${id}, I am Ana`);
  assert.equal(shown(model.requests.at(-1)).match(/"status":"not_found"/g)?.length, 2, "the third call is refused for its extra argument");
  assert.match(promptOf(model.requests[0]), /upcoming appointments: none/);
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 10:00"]);
});

test("outside opening hours nothing is booked, and the result depends on the profile", async (t) => {
  const turns = () => [book("2027-01-09", "10:00"), echo, findSlots(TUESDAY, { earliest: "20:00" }), echo];
  const approvable = setup(t, turns());
  const strict = setup(t, turns(), { ...clinic, ownerApproval: [] });
  for (const message of ["Saturday at 10?", "Tuesday night?"]) {
    assert.deepEqual(JSON.parse(await approvable.say("ana", "c1", message)), {
      status: "needs_owner_approval", note: "Outside opening hours. Nothing was booked and the owner was not asked.",
    });
    assert.deepEqual(JSON.parse(await strict.say("ana", "c1", message)), {
      status: "not_available", note: "Outside opening hours. Nothing was booked.",
    });
  }
  assert.deepEqual(times(approvable.calendar, "ana"), []);
});

test("an invalid date from the model books nothing and can be corrected in the same reply", async (t) => {
  const { calendar, model, say } = setup(t, [book("2027-02-30", "10:00"), book(TUESDAY, "10:00"), "Booked."]);
  assert.equal(await say("ana", "c1", "Cleaning at 10"), "Booked.");
  assert.match(shown(model.requests[1]), /"ok":false,"error":"A date must be a real day/);
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 10:00"]);
});

test("moving and cancelling use the ids in the prompt, which shows the result next time", async (t) => {
  const idIn = (request: ModelRequest) => /\[id (\w+)\]/.exec(promptOf(request))![1]!;
  const { calendar, model, say } = setup(t, [
    (request) => calls(call("reschedule", { id: idIn(request), date: TUESDAY, time: "14:00" })) as any, echo,
    (request) => calls(call("cancel", { id: idIn(request) })) as any, echo,
    "None.",
  ]);
  calendar.book("ana", "cleaning", TUESDAY, "10:00");
  assert.equal(JSON.parse(await say("ana", "c1", "Move it to 2pm")).appointment, "Cleaning, Tue 2027-01-05 14:00-14:40");
  assert.equal(JSON.parse(await say("ana", "c1", "Cancel it")).status, "cancelled");
  assert.match(promptOf(model.requests[2]), /14:00-14:40/);
  await say("ana", "c1", "What do I have?");
  assert.match(promptOf(model.requests.at(-1)), /upcoming appointments: none/);
});

test("correcting a detail mid-booking clears the history but keeps the offered times", async (t) => {
  const { memory, calendar, model, say } = setup(t, [
    findSlots(TUESDAY, { latest: "09:00" }), "I have 08:00 and 08:40 on Tuesday.",
    calls(call("remember", { field: "phone", value: "555-0199" })), "Updated.",
    book(TUESDAY, "08:40"), "Booked.",
    "Hello.",
  ]);
  await memory.remember("ana", "phone", "555-0100", "c0");
  await say("ana", "c1", "Cleaning tomorrow morning? My phone is 555-0100");
  await say("ana", "c1", "My phone is now 555-0199");
  calendar.book("bob", "cleaning", TUESDAY, "08:00");
  await say("ana", "c1", "The second one please");
  const request = model.requests[4];
  assert.doesNotMatch(shown(request), /555-0100/);
  assert.match(promptOf(request), /last offered for cleaning, still free: Tue 2027-01-05 08:40\./, "08:00 was taken meanwhile");
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 08:40"]);
  await say("ana", "c1", "Thanks");
  assert.doesNotMatch(promptOf(model.requests.at(-1)), /last offered/, "a used offer is dropped");
});

test("an erased preference takes the offers based on it along", async (t) => {
  const { memory, model, agent, say } = setup(t, [
    findSlots(TUESDAY), "Here are some.",
    calls(call("forget", { fields: ["preferred_time"] })), "Erased.",
    findSlots(TUESDAY), "Here are some.",
    "Hello.",
  ]);
  await memory.remember("ana", "preferred_time", "mornings", "c0");
  await memory.remember("ana", "name", "Ana", "c0");
  await say("ana", "c1", "Times tomorrow?");
  await say("ana", "c1", "Forget when I prefer to come");
  await say("ana", "c1", "Times tomorrow?");
  assert.doesNotMatch(shown(model.requests[4]), /last offered|mornings/);
  await agent.forget("ana", "everything");
  await say("ana", "c1", "Hi");
  assert.doesNotMatch(shown(model.requests.at(-1)), /last offered|Ana/);
});

test("erasing everything says what happens to appointments", async (t) => {
  const { memory, calendar, clock, say } = setup(t, [calls(call("forget", { fields: ["everything"] })), "All gone!"]);
  await memory.remember("ana", "name", "Ana", "c0");
  calendar.book("ana", "cleaning", TUESDAY, "08:00");
  calendar.book("ana", "cleaning", TUESDAY, "15:00");
  clock.now = Date.parse("2027-01-05T12:00:00-03:00");

  assert.equal(await say("ana", "c1", "Erase everything"),
    'This will erase everything I have stored about you (name), and it cannot be undone. That includes past appointments, but upcoming ones stay until you cancel them. Reply "yes" to confirm.');
  assert.equal(await say("ana", "c1", "yes"),
    "Done. I erased everything I had stored about you, except your upcoming appointments, which stay until you cancel them.");
  assert.deepEqual(await memory.recall("ana"), []);
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 15:00"]);
  clock.now = Date.parse("2027-01-04T10:00:00-03:00");
  assert.equal(calendar.upcoming("ana").length, 1, "the past appointment is gone from the file");
});

test("erasing everything also works for a customer with appointments and no facts", async (t) => {
  const { calendar, clock, say } = setup(t, [calls(call("forget", { fields: ["everything"] })), "All gone!"]);
  calendar.book("ana", "cleaning", TUESDAY, "08:00");
  clock.now = Date.parse("2027-01-06T12:00:00-03:00");
  assert.match(await say("ana", "c1", "Erase everything"), /stored about you, and it cannot be undone\. That includes past appointments/);
  await say("ana", "c1", "yes");
  assert.equal(calendar.hasAppointments("ana"), false);
});

test("a booking is still reported when the model fails right after it", async (t) => {
  const { calendar, say } = setup(t, [book(TUESDAY, "10:00"), new Error("model is down"), new Error("model is down")]);
  assert.equal(await say("ana", "c1", "Cleaning at 10"),
    "I could not finish my answer, but your calendar was updated. Your upcoming appointments are now: Cleaning, Tue 2027-01-05 10:00-10:40.");
  assert.equal(calendar.upcoming("ana").length, 1);
  await assert.rejects(say("ana", "c1", "Hi"), /model is down/, "with no change, the failure is passed on");
});

test("a time the customer did not ask for is not booked until they accept it", async (t) => {
  // What the live model did: it looked for times and booked another one in the same reply.
  const { calendar, model, say } = setup(t, [
    findSlots(TUESDAY, { latest: "12:00" }), book(TUESDAY, "09:20"), echo,
    book(TUESDAY, "09:20"), echo,
  ]);
  const asked = JSON.parse(await say("ana", "c1", "A cleaning tomorrow morning, could it be at 9?"));
  assert.equal(asked.status, "ask_customer_first");
  assert.deepEqual(times(calendar, "ana"), []);
  assert.match(shown(model.requests[1]), /"any_start":\{"Tue 2027-01-05":\["08:00-11:20"\]\}/, "the model can see that 09:00 is free");

  assert.equal(JSON.parse(await say("ana", "c1", "Yes please")).status, "booked");
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 09:20"]);
});

test("a free time the customer names is booked at once", async (t) => {
  const { calendar, say } = setup(t, [findSlots(TUESDAY), book(TUESDAY, "09:00"), echo]);
  assert.equal(JSON.parse(await say("ana", "c1", "Quero uma limpeza amanhã, pode ser às 9h?")).status, "booked");
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 09:00"]);
});

test("an appointment is not moved to a time the customer did not ask for", async (t) => {
  const move = (time: string): ScriptedTurn => (request) =>
    calls(call("reschedule", { id: /\[id (\w+)\]/.exec(promptOf(request))![1]!, date: TUESDAY, time })) as any;
  const { calendar, say } = setup(t, [move("10:20"), echo, move("10:20"), echo]);
  calendar.book("ana", "cleaning", TUESDAY, "10:00");
  assert.equal(JSON.parse(await say("ana", "c1", "Can it be a bit later?")).status, "ask_customer_first");
  assert.deepEqual(times(calendar, "ana"), ["2027-01-05 10:00"]);
  assert.equal(JSON.parse(await say("ana", "c1", "Yes")).status, "rescheduled");
});

test("recognises a time written in digits", () => {
  const yes = { "09:00": ["at 9?", "9am", "às 9h", "09:00", "9 a.m."], "09:20": ["9:20", "9h20", "9.20"], "15:00": ["3pm", "at 3", "15h", "15:00"], "12:00": ["12pm", "at 12"] };
  const no = { "09:00": ["9pm", "9:20", "9/1", "2027-01-09", "19h", "in the morning", "555-0109"], "09:20": ["at 9", "20"], "15:00": ["3am", "3:30", "13h"], "21:00": ["9am"] };
  for (const [time, texts] of Object.entries(yes)) for (const text of texts) assert.ok(namesTime(text, time), `${text} is ${time}`);
  for (const [time, texts] of Object.entries(no)) for (const text of texts) assert.ok(!namesTime(text, time), `${text} is not ${time}`);
});
