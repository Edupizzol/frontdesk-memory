// Runs the benchmark and prints the comparison table: npm run benchmark -- [options]
//   --set dev|held-out   which conversations (default: held-out)
//   --report             print the table from the saved replies; needs no key and calls no model
//   --only <text>        run only what has this in its name, such as "dev-1" or "dev-2/front-desk"
//   --fresh              throw the saved replies away and start again
//   --minutes <n>        start nothing new after n minutes; run the command again to continue
//   --max-requests <n>   never send more than n requests for this set (default: 200)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_MODEL } from "../src/agent.ts";
import { loadBusinessProfile } from "../src/business-profile.ts";
import { Recorder } from "./recorder.ts";
import { report, type Results } from "./report.ts";
import { Interrupted, runUnit } from "./runner.ts";
import type { Conversation } from "./score.ts";
import { createModel, SYSTEMS } from "./systems.ts";

// Twelve requests a minute, under the free tier's fifteen.
const GAP_MS = 5000;

const root = fileURLToPath(new URL("../", import.meta.url));
const { values: options } = parseArgs({
  options: {
    set: { type: "string", default: "held-out" },
    report: { type: "boolean", default: false },
    only: { type: "string", default: "" },
    fresh: { type: "boolean", default: false },
    minutes: { type: "string", default: "Infinity" },
    "max-requests": { type: "string", default: "200" },
  },
});
// A short message instead of a stack trace.
process.on("uncaughtException", (error) => {
  console.error(error.message);
  process.exit(1);
});

if (!["dev", "held-out"].includes(options.set)) throw new Error('--set must be "dev" or "held-out"');

const setFile = `${root}benchmark/conversations/${options.set}.json`;
const resultsFile = `${root}benchmark/results/${options.set}.json`;
mkdirSync(`${root}benchmark/results`, { recursive: true });
const conversations: Conversation[] = JSON.parse(readFileSync(setFile, "utf8"));
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** The current commit or, for a merge, the two that were joined, because a trial merge may never be published. */
function commits(): string[] {
  const parents = git("log", "-1", "--format=%P").split(" ");
  return parents.length > 1 ? parents : [git("rev-parse", "HEAD")];
}

/** Everything that decides the replies. The scorer and the report are left out: they can be run again on saved replies. */
function fingerprint(): string {
  const files = [
    ...readdirSync(`${root}src`).filter((name) => name.endsWith(".ts")).sort().map((name) => `src/${name}`),
    ...readdirSync(`${root}profiles`).sort().map((name) => `profiles/${name}`),
    "benchmark/systems.ts", "benchmark/runner.ts", "package-lock.json", `benchmark/conversations/${options.set}.json`,
  ];
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\n`).update(readFileSync(root + file));
  return hash.digest("hex").slice(0, 16);
}

if (options.fresh && !options.report) rmSync(resultsFile, { force: true });
const saved: Results | undefined = existsSync(resultsFile) ? JSON.parse(readFileSync(resultsFile, "utf8")) : undefined;
const current = fingerprint();

if (options.report) {
  if (!saved) throw new Error(`There are no saved replies for "${options.set}"`);
  if (saved.fingerprint !== current) console.error("Note: the code or the conversations changed after these replies were saved.\n");
  console.log(report(saved, conversations));
} else {
  await run();
}

async function run(): Promise<void> {
  if (saved && saved.fingerprint !== current) {
    throw new Error("The code or the conversations changed after the saved replies. Use --fresh to start again, or --report to print them.");
  }
  const results: Results = saved ?? {
    set: options.set, model: DEFAULT_MODEL, commits: commits(), fingerprint: current,
    startedAt: new Date().toISOString(), units: [], requests: [],
  };
  const todo = conversations
    .flatMap((conversation) => SYSTEMS.map((system) => ({ conversation, system })))
    .filter(({ conversation, system }) => !results.units.some((unit) => unit.conversation === conversation.id && unit.system === system))
    .filter(({ conversation, system }) => `${conversation.id}/${system}`.includes(options.only));

  if (todo.length) {
    // The results name a commit, so that commit must hold the code that gave them.
    if (git("status", "--porcelain", "--", "src", "profiles", "benchmark", "package-lock.json", ":!benchmark/results")) {
      throw new Error("Commit your changes first, so the results can name the code they came from.");
    }
    if (!process.env.GEMINI_API_KEY && existsSync(`${root}.env`)) process.loadEnvFile(`${root}.env`);
    if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is missing. Use --report to print the saved results.");
  }

  const recorder = new Recorder(fetch, GAP_MS, Number(options["max-requests"]));
  recorder.requests.push(...results.requests);
  results.requests = recorder.requests;
  // createPatientFetch calls the global fetch, so this sees each attempt, including refused ones.
  globalThis.fetch = recorder.fetch;
  const save = () => writeFileSync(resultsFile, `${JSON.stringify(results, null, 1)}\n`);
  const stopAt = Date.now() + Number(options.minutes) * 60_000;

  for (const { conversation, system } of todo) {
    if (Date.now() > stopAt) {
      console.error("Time is up. Run the same command again to continue.");
      break;
    }
    recorder.unit = `${conversation.id}/${system}`;
    const requestsBefore = recorder.requests.length;
    const profile = loadBusinessProfile(`${root}profiles/${conversation.business}.json`);
    try {
      results.units.push(await runUnit(conversation, system, profile, createModel(), recorder));
      results.finishedAt = new Date().toISOString();
      console.error(`${recorder.unit} done, ${recorder.requests.length} requests so far`);
    } catch (error) {
      // Spent, but not part of any answer that is scored.
      for (const request of recorder.requests.slice(requestsBefore)) request.unit += " (interrupted)";
      if (!(error instanceof Interrupted)) throw error;
      const why = recorder.daySpent ?? error.message;
      console.error(`${recorder.unit} stopped: ${why}. Run the same command again to continue.`);
      process.exitCode = 1;
      break;
    } finally {
      save();
    }
  }
  console.log(report(results, conversations));
}
