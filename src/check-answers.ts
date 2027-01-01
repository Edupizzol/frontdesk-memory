// Asks the live model the fixed questions and checks the answers: node src/check-answers.ts [question id...]
// Needs GEMINI_API_KEY. Every reply is saved, so a wrong verdict can be found by reading.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createFrontDeskAgent } from "./agent.ts";
import { QUESTIONS } from "./answer-questions.ts";
import { loadBusinessProfile, profileInstructions } from "./business-profile.ts";
import { Calendar } from "./calendar.ts";
import { CustomerMemory } from "./customer-memory.ts";

// The free tier takes 15 requests a minute.
const REQUEST_GAP_MS = 4200;
// The prompt carries the date, so it is fixed to keep runs comparable. A Friday evening, after closing.
const NOW = Date.parse("2027-01-01T18:50:00-03:00");

interface ModelCall {
  status: number;
  /** Omega's note to stop and answer now, added from the second call of a message on. */
  budgetNote: boolean;
  text: string;
  tools: string;
}

let calls: ModelCall[] = [];
let requests = 0;
let lastRequest = 0;
const send = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  await delay(Math.max(0, lastRequest + REQUEST_GAP_MS - Date.now()));
  lastRequest = Date.now();
  requests++;
  const response = await send(input, init);
  const call: ModelCall = { status: response.status, budgetNote: String(init?.body).includes("[BUDGET]"), text: "", tools: "" };
  calls.push(call);
  if (response.ok) {
    for (const line of (await response.clone().text()).split("\n")) {
      if (!line.startsWith("data: {")) continue;
      const delta = JSON.parse(line.slice(6)).choices?.[0]?.delta;
      call.text += delta?.content ?? "";
      for (const { function: used } of delta?.tool_calls ?? []) call.tools += `${used?.name ?? ""}${used?.arguments ?? ""}`;
    }
  }
  return response;
};

const wanted = process.argv.slice(2);
const unknown = wanted.find((id) => !QUESTIONS.some((question) => question.id === id));
if (unknown) throw new Error(`No question "${unknown}". Use ${QUESTIONS.map(({ id }) => id).join(", ")}`);
const questions = QUESTIONS.filter(({ id }) => !wanted.length || wanted.includes(id));

const resultsDir = fileURLToPath(new URL("../.data/answers/", import.meta.url));
mkdirSync(resultsDir, { recursive: true });
const results = join(resultsDir, `${new Date().toISOString().replaceAll(":", "-")}.jsonl`);
const scratch = mkdtempSync(join(tmpdir(), "frontdesk-answers-"));
const score = new Map(questions.map(({ id }) => [id, { right: 0, runs: 0 }]));
let failed = false;

try {
  // Round by round, so a run that is cut short still covers every question.
  for (let round = 0; !failed && round < Math.max(...questions.map(({ runs }) => runs)); round++) {
    for (const question of questions.filter(({ runs }) => round < runs)) {
      const name = `${question.id}-${round + 1}`;
      const profile = loadBusinessProfile(fileURLToPath(new URL(`../profiles/${question.business}.json`, import.meta.url)));
      const agent = createFrontDeskAgent({
        memory: new CustomerMemory(join(scratch, `${name}-memory.json`)),
        calendar: new Calendar(profile, join(scratch, `${name}-calendar.json`), () => NOW),
        businessName: profile.name,
        instructions: profileInstructions(profile),
      });
      calls = [];
      try {
        const { text } = await agent.reply({ customerId: name, chatId: name, message: question.ask });
        const problem = question.problem(text, profile);
        const tally = score.get(question.id)!;
        tally.runs++;
        if (!problem) tally.right++;
        appendFileSync(results, `${JSON.stringify({ name, ask: question.ask, reply: text, problem, calls })}\n`);
        console.log(`${problem ? `WRONG (${problem})` : "ok"} ${name}: ${text.replace(/\s+/g, " ")}`);
      } catch (error) {
        appendFileSync(results, `${JSON.stringify({ name, ask: question.ask, error: (error as Error).message, calls })}\n`);
        console.error(`Stopped at ${name}: ${(error as Error).message}`);
        failed = true;
        break;
      }
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log();
for (const [id, { right, runs }] of score) console.log(`${id}: ${right} of ${runs} right`);
console.log(`${requests} requests. Replies saved in ${results}`);
if (failed || [...score.values()].some(({ right, runs }) => right < runs)) process.exitCode = 1;
