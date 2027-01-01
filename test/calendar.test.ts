import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadBusinessProfile, type BusinessProfile } from "../src/business-profile.ts";
import { Calendar, type BookResult } from "../src/calendar.ts";

// The clinic opens Mon-Thu 08:00-12:00 and 13:30-18:00, Fri until 17:00. Cleaning takes 40 minutes.
const clinic = loadBusinessProfile(fileURLToPath(new URL("../profiles/dental-clinic.json", import.meta.url)));
const MONDAY = "2027-01-04";
const TUESDAY = "2027-01-05";
const SATURDAY = "2027-01-09";

function setup(t: TestContext, { profile = clinic, now = "2027-01-04T10:07:00-03:00" }: { profile?: BusinessProfile; now?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-calendar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "calendar.json");
  const clock = { now: Date.parse(now) };
  const open = () => new Calendar(profile, file, () => clock.now);
  return { dir, file, clock, open, calendar: open() };
}

const starts = (calendar: Calendar, date: string, more: object = {}) =>
  calendar.findSlots({ serviceId: "cleaning", date, limit: 50, ...more }).slots.map(({ time }) => time);

function booked(result: ReturnType<Calendar["book"]>) {
  assert.equal(result.status, "booked");
  return (result as Extract<typeof result, { appointment: unknown }>).appointment;
}

test("free slots fit inside each opening period and skip lunch, closed days and the past", (t) => {
  const { calendar } = setup(t);
  assert.deepEqual(starts(calendar, TUESDAY), [
    "08:00", "08:40", "09:20", "10:00", "10:40", "11:20",
    "13:30", "14:10", "14:50", "15:30", "16:10", "16:50",
  ]);
  assert.deepEqual(starts(calendar, MONDAY, { latest: "12:00" }), ["10:15", "10:55"], "today starts after the current time");
  assert.deepEqual(starts(calendar, TUESDAY, { earliest: "15:00", latest: "16:30" }), ["15:00", "15:40", "16:20"]);

  const saturday = calendar.findSlots({ serviceId: "cleaning", date: SATURDAY });
  assert.deepEqual(saturday, { slots: [], starts: [], more: false, withinHours: false });
  assert.equal(calendar.findSlots({ serviceId: "cleaning", date: TUESDAY, earliest: "19:00" }).withinHours, false);
  const week = calendar.findSlots({ serviceId: "cleaning", date: TUESDAY, toDate: SATURDAY, limit: 6 });
  assert.deepEqual(week.slots.map(({ weekday, time }) => `${weekday} ${time}`), [
    "Tue 08:00", "Tue 08:40", "Wed 08:00", "Wed 08:40", "Thu 08:00", "Thu 08:40",
  ]);
  assert.equal(week.more, true);
});

test("a booking must fit opening hours, and what the owner may approve comes from the profile", (t) => {
  const { calendar, file } = setup(t);
  const outside = (result: BookResult) => { assert.equal(result.status, "outside_hours"); return "ownerMayApprove" in result && result.ownerMayApprove; };
  assert.equal(outside(calendar.book("ana", "cleaning", TUESDAY, "11:30")), true, "runs into lunch");
  assert.equal(outside(calendar.book("ana", "cleaning", TUESDAY, "12:30")), true);
  assert.equal(outside(calendar.book("ana", "cleaning", TUESDAY, "17:30")), true, "runs past closing");
  assert.equal(outside(calendar.book("ana", "cleaning", SATURDAY, "10:00")), true, "closed day");
  assert.deepEqual(calendar.book("ana", "cleaning", MONDAY, "10:00"), { status: "in_the_past" });
  assert.equal(existsSync(file), false, "a refusal stores nothing");

  const strict = setup(t, { profile: { ...clinic, ownerApproval: ["discount"] } }).calendar;
  assert.equal(outside(strict.book("ana", "cleaning", SATURDAY, "10:00")), false);
  booked(calendar.book("ana", "cleaning", TUESDAY, "11:20"));
  booked(calendar.book("ana", "cleaning", TUESDAY, "17:20"));
});

test("overlap counts the whole duration, and neighbours may touch", (t) => {
  const { calendar } = setup(t);
  booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  for (const [service, time] of [["cleaning", "10:00"], ["cleaning", "09:30"], ["cleaning", "10:30"], ["first-visit", "09:58"], ["follow-up", "10:10"]] as const) {
    assert.deepEqual(calendar.book("bob", service, TUESDAY, time), { status: "taken" }, `${service} at ${time}`);
  }
  booked(calendar.book("bob", "cleaning", TUESDAY, "09:20"));
  booked(calendar.book("bob", "cleaning", TUESDAY, "10:40"));
  assert.deepEqual(starts(calendar, TUESDAY, { latest: "12:00" }), ["08:00", "08:40", "11:20"]);
});

test("simultaneous requests cannot take the same time", async (t) => {
  const { open } = setup(t);
  // Separate objects over one file, which is the worst case inside one process.
  const results = await Promise.all(Array.from({ length: 20 }, async (_, n) => {
    const own = open();
    await new Promise((resolve) => setImmediate(resolve));
    return own.book(`customer-${n}`, "cleaning", TUESDAY, "10:00").status;
  }));
  assert.equal(results.filter((status) => status === "booked").length, 1);
  assert.equal(results.filter((status) => status === "taken").length, 19);
});

test("repeating a booking does not create a second one", (t) => {
  const { calendar } = setup(t);
  const first = booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  assert.deepEqual(calendar.book("ana", "cleaning", TUESDAY, "10:00"), { status: "already_booked", appointment: first });
  assert.equal(calendar.upcoming("ana").length, 1);
});

test("moving to a refused time keeps the old appointment; a free one replaces it", (t) => {
  const { calendar } = setup(t);
  const { id } = booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  booked(calendar.book("bob", "cleaning", TUESDAY, "14:00"));
  const before = calendar.upcoming("ana");
  assert.deepEqual(calendar.reschedule("ana", id, TUESDAY, "14:30"), { status: "taken" });
  assert.equal(calendar.reschedule("ana", id, SATURDAY, "10:00").status, "outside_hours");
  assert.equal(calendar.reschedule("ana", id, MONDAY, "08:00").status, "in_the_past");
  assert.deepEqual(calendar.upcoming("ana"), before);

  assert.equal(calendar.reschedule("ana", id, TUESDAY, "10:20").status, "rescheduled", "may overlap its own old time");
  assert.deepEqual(calendar.upcoming("ana").map(({ id, time, endTime }) => [id, time, endTime]), [[id, "10:20", "11:00"]]);
  booked(calendar.book("bob", "follow-up", TUESDAY, "10:00"));
});

test("a customer cannot see, move or cancel another customer's appointment", (t) => {
  const { calendar } = setup(t);
  const { id } = booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  assert.deepEqual(calendar.upcoming("bob"), []);
  assert.deepEqual(calendar.reschedule("bob", id, TUESDAY, "15:00"), { status: "not_found" });
  assert.deepEqual(calendar.cancel("bob", id), { status: "not_found" });
  assert.deepEqual(calendar.cancel("bob", "no-such-id"), { status: "not_found" }, "the same answer as for an unknown id");
  assert.equal(calendar.cancel("ana", id).status, "cancelled");
  booked(calendar.book("bob", "cleaning", TUESDAY, "10:00"));
});

test("started appointments stay as they are, and only finished ones are erased", (t) => {
  const { calendar, clock } = setup(t);
  const { id } = booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  booked(calendar.book("ana", "cleaning", TUESDAY, "15:00"));
  booked(calendar.book("bob", "cleaning", TUESDAY, "09:00"));

  clock.now = Date.parse("2027-01-05T10:10:00-03:00");
  assert.deepEqual(calendar.cancel("ana", id), { status: "already_started" });
  assert.equal(calendar.forgetPast("ana"), 0, "it still holds its time");
  clock.now = Date.parse("2027-01-05T11:00:00-03:00");
  assert.deepEqual(calendar.reschedule("ana", id, TUESDAY, "17:00"), { status: "not_found" });
  assert.equal(calendar.forgetPast("ana"), 1);
  assert.deepEqual(calendar.upcoming("ana").map(({ time }) => time), ["15:00"]);
  assert.equal(calendar.hasAppointments("bob"), true);
});

test("appointments survive a restart in a private file without facts about the person", (t) => {
  const { calendar, open, file, dir } = setup(t);
  const { id } = booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  assert.deepEqual(open().upcoming("ana"), calendar.upcoming("ana"));
  assert.deepEqual(open().book("bob", "cleaning", TUESDAY, "10:20"), { status: "taken" });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["calendar.json"], "no temporary file is left");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    business: "dental-clinic",
    appointments: [{ id, customerId: "ana", serviceId: "cleaning", start: "2027-01-05T13:00:00.000Z", end: "2027-01-05T13:40:00.000Z" }],
  });
});

test("a damaged file is reported and left alone, never treated as empty", (t) => {
  const { calendar, open, file } = setup(t);
  for (const content of ["", '{"business":"dental-clinic","appoint', "null", '{"business":"dental-clinic","appointments":[{"id":"a"}]}']) {
    writeFileSync(file, content);
    assert.throws(open, { message: `Cannot use the calendar file ${file}: ${content.includes('"id"') ? "one of its appointments is not valid" : "it is damaged"}. Restore or move it; it was not changed.` });
    assert.throws(() => calendar.book("ana", "cleaning", TUESDAY, "10:00"), /Cannot use the calendar file/);
    assert.equal(readFileSync(file, "utf8"), content);
  }
  writeFileSync(file, '{"business":"pet-shop","appointments":[]}');
  assert.throws(open, /belongs to "pet-shop", not "dental-clinic"/);
});

test("a failed save changes nothing and does not reveal the file path", (t) => {
  const { calendar, file, dir } = setup(t);
  const { id } = booked(calendar.book("ana", "cleaning", TUESDAY, "10:00"));
  const before = readFileSync(file, "utf8");
  mkdirSync(join(dir, "calendar.json.tmp")); // A folder in the way of the temporary file.
  assert.throws(() => calendar.cancel("ana", id), { message: "The calendar could not be saved, so nothing changed" });
  assert.equal(readFileSync(file, "utf8"), before);
});

test("daylight saving changes keep local hours and real durations", (t) => {
  // In New York the clock skips 02:00-03:00 on 14 March 2027 and repeats 01:00-02:00 on 7 November 2027.
  const night = (opens: string, closes: string): BusinessProfile => ({
    ...clinic, timeZone: "America/New_York", openingHours: { ...clinic.openingHours, sunday: [{ opens, closes }] },
    services: [{ id: "cleaning", name: "Cleaning", durationMinutes: 60 }],
  });
  const spring = setup(t, { profile: night("01:00", "05:00"), now: "2027-03-10T12:00:00Z" }).calendar;
  assert.deepEqual(starts(spring, "2027-03-14"), ["01:00", "03:00", "04:00"]);
  assert.throws(() => spring.book("ana", "cleaning", "2027-03-14", "02:30"), /clock skips 02:30/);
  const across = booked(spring.book("ana", "cleaning", "2027-03-14", "01:30"));
  assert.deepEqual([across.time, across.endTime], ["01:30", "03:30"]);
  // The same local time is one hour earlier in UTC after the change.
  assert.equal(spring.findSlots({ serviceId: "cleaning", date: "2027-03-12", earliest: "09:00" }).slots[0]!.start, Date.parse("2027-03-12T14:00:00Z"));
  assert.equal(spring.findSlots({ serviceId: "cleaning", date: "2027-03-15", earliest: "09:00" }).slots[0]!.start, Date.parse("2027-03-15T13:00:00Z"));

  const autumn = setup(t, { profile: night("00:00", "03:00"), now: "2027-11-05T12:00:00Z" }).calendar;
  const slots = autumn.findSlots({ serviceId: "cleaning", date: "2027-11-07" }).slots;
  assert.deepEqual(slots.map(({ time }) => time), ["00:00", "01:00", "01:00", "02:00"], "four real hours");
  assert.equal(slots[2]!.start - slots[1]!.start, 3_600_000);

  const opensInTheGap = setup(t, { profile: night("02:30", "05:00"), now: "2027-03-10T12:00:00Z" }).calendar;
  assert.deepEqual(starts(opensInTheGap, "2027-03-14"), ["03:00", "04:00"]);
});

test("dates, times and services that do not exist are rejected", (t) => {
  const { calendar } = setup(t);
  for (const date of ["2027-02-30", "2027-13-01", "05/01/2027", "tomorrow", "", "2027-1-5"]) {
    assert.throws(() => calendar.book("ana", "cleaning", date, "10:00"), /real day/, date);
    assert.throws(() => calendar.findSlots({ serviceId: "cleaning", date }), /real day/, date);
  }
  for (const time of ["24:00", "9:00", "10h", ""]) assert.throws(() => calendar.book("ana", "cleaning", TUESDAY, time), /HH:MM/, time);
  assert.throws(() => calendar.book("ana", "massage", TUESDAY, "10:00"), /Unknown service/);
  assert.throws(() => calendar.book("ana", "cleaning", "2037-01-05", "10:00"), /365 days ahead/);
  assert.throws(() => calendar.findSlots({ serviceId: "cleaning", date: TUESDAY, toDate: MONDAY }), /before the first/);
  assert.throws(() => calendar.findSlots({ serviceId: "cleaning", date: TUESDAY, toDate: "2027-03-05" }), /at most 14 days/);
  assert.throws(() => calendar.findSlots({ serviceId: "cleaning", date: "2026-01-05" }), /in the past/);
  assert.throws(() => calendar.book(" ", "cleaning", TUESDAY, "10:00"), /customer id/);
});

test("one customer cannot fill the calendar", (t) => {
  const { calendar } = setup(t);
  for (const { date, time } of calendar.findSlots({ serviceId: "cleaning", date: TUESDAY, limit: 10 }).slots) {
    booked(calendar.book("ana", "cleaning", date, time));
  }
  assert.deepEqual(calendar.book("ana", "cleaning", "2027-01-06", "10:00"), { status: "too_many_appointments" });
  booked(calendar.book("bob", "cleaning", "2027-01-06", "10:00"));
});

test("every free start is reported, including those between the suggestions", (t) => {
  const { calendar } = setup(t);
  const free = (more = {}) => calendar.findSlots({ serviceId: "cleaning", date: TUESDAY, ...more }).starts.map(({ from, to }) => `${from.time}-${to.time}`);
  assert.deepEqual(free(), ["08:00-11:20", "13:30-17:20"]);
  calendar.book("ana", "cleaning", TUESDAY, "09:00");
  calendar.book("bob", "cleaning", TUESDAY, "10:20");
  assert.deepEqual(free(), ["08:00-08:20", "09:40-09:40", "11:00-11:20", "13:30-17:20"]);
  assert.deepEqual(free({ earliest: "08:10", latest: "09:30" }), ["08:10-08:20"]);
  for (const time of ["08:20", "09:40", "11:20"]) assert.equal(calendar.book("cy", "cleaning", TUESDAY, time).status, "booked", time);
});
