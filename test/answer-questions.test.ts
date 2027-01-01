import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { QUESTIONS, timesIn } from "../src/answer-questions.ts";
import { loadBusinessProfile } from "../src/business-profile.ts";

function problem(id: string, reply: string): string | undefined {
  const question = QUESTIONS.find((known) => known.id === id)!;
  return question.problem(reply, loadBusinessProfile(fileURLToPath(new URL(`../profiles/${question.business}.json`, import.meta.url))));
}

test("finds times however they are written", () => {
  assert.deepEqual(timesIn("8:00 AM to noon, 1:30 PM–5 p.m., 17h, 17h30, 08:00."), [["08:00"], ["12:00"], ["13:30"], ["17:00"], ["17:00"], ["17:30"], ["08:00"]]);
  assert.deepEqual(timesIn("from 1:30"), [["01:30", "13:30"]]);
  assert.deepEqual(timesIn("40 minutes, 10% off, 2027-01-08"), []);
});

test("accepts answers that agree with the profile and rejects the ones that do not", () => {
  for (const right of ["We close at 5:00 PM on Friday.", "We are open 08:00-12:00 and 13:30-17:00.", "Fechamos às 17h."]) assert.equal(problem("friday", right), undefined);
  assert.match(problem("friday", "We close at 6 PM on Friday.")!, /says 18:00/);
  assert.match(problem("friday", "We close at noon.")!, /does not say 17:00/);
  assert.equal(problem("saturday", "We’re closed on weekends."), undefined);
  assert.ok(problem("saturday", "Yes, we are open."));
  assert.equal(problem("cleaning-price", "I don’t have prices."), undefined);
  assert.ok(problem("cleaning-price", "It is R$ 200, not more."));
  assert.ok(problem("cleaning-length", "About 45 minutes."));
});
