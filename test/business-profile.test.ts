import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { loadBusinessProfile, profileInstructions } from "../src/business-profile.ts";

const shipped = (name: string) => fileURLToPath(new URL(`../profiles/${name}.json`, import.meta.url));

function writeProfile(t: TestContext, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "shop.json");
  writeFileSync(file, content);
  return file;
}

/** Breaks one thing in a valid profile and expects the exact message, including the file. */
function rejects(t: TestContext, change: (profile: any) => void, problem: string): void {
  const profile = JSON.parse(readFileSync(shipped("dental-clinic"), "utf8"));
  change(profile);
  const file = writeProfile(t, JSON.stringify(profile));
  assert.throws(() => loadBusinessProfile(file), { message: `Business profile ${file}: ${problem}` });
}

test("swapping the profile changes services, hours and rules with no code change", () => {
  const promptFor = (name: string) => profileInstructions(loadBusinessProfile(shipped(name)));
  assert.equal(promptFor("dental-clinic"), [
    "Services: First visit (45 min), Cleaning (40 min), Follow-up visit (20 min). Offer nothing else.",
    "Hours (America/Sao_Paulo): Mon-Thu 08:00-12:00, 13:30-18:00; Fri 08:00-12:00, 13:30-17:00; Sat-Sun closed.",
    "Only the owner can approve: discount, out-of-hours. Never approve or promise these.",
    "Never answer or advise on: symptoms, pain or emergencies; diagnosis, treatment or medication; exam results. Say a person on the team must handle it.",
  ].join("\n"));
  assert.equal(promptFor("pet-shop"), [
    "Services: Bath (60 min), Bath and haircut (90 min), Nail trim (15 min). Offer nothing else.",
    "Hours (America/Sao_Paulo): Mon closed; Tue-Sat 09:00-19:00; Sun 10:00-14:00.",
    "Only the owner can approve: discount. Never approve or promise these.",
    "Not available: out-of-hours.",
    "Never answer or advise on: pet illness, injuries or medication; complaints about a past visit. Say a person on the team must handle it.",
  ].join("\n"));
});

test("a loaded profile gives code the lunch break, closed days and approval rules", () => {
  const clinic = loadBusinessProfile(shipped("dental-clinic"));
  assert.deepEqual(clinic.openingHours.monday, [{ opens: "08:00", closes: "12:00" }, { opens: "13:30", closes: "18:00" }]);
  assert.deepEqual(clinic.openingHours.sunday, []);
  assert.deepEqual(clinic.ownerApproval, ["discount", "out_of_hours"]);
});

test("empty rule lists leave no dangling sentences in the prompt", () => {
  const clinic = loadBusinessProfile(shipped("dental-clinic"));
  const prompt = profileInstructions({ ...clinic, ownerApproval: [], humanTopics: [] });
  assert.doesNotMatch(prompt, /Only the owner|Never answer/);
  assert.match(prompt, /Not available: discount, out-of-hours\./);
});

test("reports a missing file and malformed JSON", (t) => {
  assert.throws(() => loadBusinessProfile("/nowhere/shop.json"), /Business profile \/nowhere\/shop\.json: ENOENT/);
  const file = writeProfile(t, '{ "id": ');
  assert.throws(() => loadBusinessProfile(file), (error: Error) =>
    error.message.startsWith(`Business profile ${file}: is not valid JSON: `));
});

test("rejects missing, unknown and mistyped fields", (t) => {
  rejects(t, (p) => delete p.name, "name is missing");
  rejects(t, (p) => delete p.openingHours.sunday, "openingHours.sunday is missing");
  rejects(t, (p) => (p.services[1].price = 10), "services[1].price is not a known field; expected id, name, durationMinutes");
  rejects(t, (p) => (p.name = "  "), 'name must be non-empty text, got "  "');
  rejects(t, (p) => (p.humanTopics = "pain"), 'humanTopics must be a list, got "pain"');
  rejects(t, (p) => (p.services[0] = null), "services[0] must be an object, got null");
  const file = writeProfile(t, "[]");
  assert.throws(() => loadBusinessProfile(file), /the whole file must be an object, got \[\]/);
});

test("rejects bad services", (t) => {
  rejects(t, (p) => (p.services = []), "services must have at least one service");
  rejects(t, (p) => (p.services[2].id = "first-visit"), 'services[2].id repeats "first-visit", already used by services[0]');
  rejects(t, (p) => (p.services[0].id = "First Visit"),
    'services[0].id must use lowercase letters, digits and single hyphens, got "First Visit"');
  for (const bad of [0, -30, 22.5, 1441, "30"]) {
    rejects(t, (p) => (p.services[1].durationMinutes = bad),
      `services[1].durationMinutes must be a whole number of minutes from 1 to 1440, got ${JSON.stringify(bad)}`);
  }
});

test("rejects bad opening hours", (t) => {
  for (const bad of ["9:00", "24:00", "12:60", "noon", 900]) {
    rejects(t, (p) => (p.openingHours.monday[0].opens = bad),
      `openingHours.monday[0].opens must be a 24-hour time such as "09:00", got ${JSON.stringify(bad)}`);
  }
  for (const closes of ["07:00", "08:00"]) {
    rejects(t, (p) => (p.openingHours.monday[0].closes = closes),
      `openingHours.monday[0].closes must be later than opens (08:00), got ${closes}`);
  }
  rejects(t, (p) => (p.openingHours.friday[1].opens = "11:30"),
    "openingHours.friday[1] overlaps or comes before the previous period (08:00-12:00)");
});

test("rejects unknown time zones and approval actions", (t) => {
  for (const bad of ["Mars/Olympus", "-03:00"]) {
    rejects(t, (p) => (p.timeZone = bad), `timeZone must be an IANA time zone such as "America/Sao_Paulo", got "${bad}"`);
  }
  rejects(t, (p) => p.ownerApproval.push("free_gift"),
    'ownerApproval[2] must be one of discount, out_of_hours, got "free_gift"');
});
