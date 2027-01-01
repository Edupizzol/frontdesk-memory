// Turns the saved replies into the comparison table. Verdicts are worked out again each time, never stored.
import type { RequestRecord } from "./recorder.ts";
import type { UnitResult } from "./runner.ts";
import { score, type Conversation, type Question, type Verdict } from "./score.ts";
import { SYSTEM_LABELS, SYSTEMS, type SystemName } from "./systems.ts";

export interface Results {
  set: string;
  model: string;
  /** The commit whose code gave the replies, or the two that were merged for the run. */
  commits: string[];
  /** A hash of the code and conversations that decide the replies. */
  fingerprint: string;
  startedAt: string;
  finishedAt?: string;
  units: UnitResult[];
  /** Every request made, including those of units that were interrupted and repeated. */
  requests: RequestRecord[];
}

interface Scored {
  unit: UnitResult;
  question: Question;
  reply: string;
  error?: string;
  erasedShown: string[];
  verdict: Verdict;
}

export function scoreUnits(units: UnitResult[], conversations: Conversation[]): Scored[] {
  return units.flatMap((unit) => {
    const conversation = conversations.find(({ id }) => id === unit.conversation)!;
    return unit.answers.map(({ question: id, reply, error, erasedShown }) => {
      const question = conversation.questions.find((candidate) => candidate.id === id)!;
      return { unit, question, reply, error, erasedShown, verdict: score(question, reply) };
    });
  });
}

export function report(results: Results, conversations: Conversation[]): string {
  const scored = scoreUnits(results.units, conversations);
  const row = (label: string, cell: (system: SystemName) => string) => `| ${label} | ${SYSTEMS.map(cell).join(" | ")} |`;
  const count = (items: boolean[]) => `${items.filter(Boolean).length}/${items.length}`;
  const of = (system: SystemName) => scored.filter(({ unit }) => unit.system === system);
  const passed = (system: SystemName, ...categories: Question["category"][]) =>
    count(of(system).filter(({ question }) => categories.includes(question.category)).map(({ verdict }) => verdict.pass));
  const check = (system: SystemName, name: keyof Verdict) =>
    count(of(system).flatMap(({ verdict }) => verdict[name] ?? []));
  const residue = (system: SystemName) => results.units.filter((unit) => unit.system === system).flatMap((unit) => unit.residue);
  // Interrupted runs carry a mark in their name, so they count only in the total below.
  const tokens = (system: SystemName) => {
    const requests = results.requests.filter(({ unit, status }) => unit.endsWith(`/${system}`) && status === 200);
    const sum = (key: "inputTokens" | "outputTokens") => requests.reduce((total, request) => total + request[key], 0);
    return `${requests.length} / ${sum("inputTokens").toLocaleString("en-US")} / ${sum("outputTokens").toLocaleString("en-US")}`;
  };

  const expected = conversations.length * SYSTEMS.length;
  const questions = conversations.reduce((total, { questions: { length } }) => total + length, 0);
  const all = results.requests;
  const lines = [
    `Set \`${results.set}\`: ${conversations.length} conversations, ${questions} questions per system, each asked once. Model \`${results.model}\`. ` +
      `Code from ${results.commits.map((commit) => `\`${commit.slice(0, 7)}\``).join(" merged with ")}, run on ${(results.finishedAt ?? results.startedAt).slice(0, 10)}.`,
    "",
    ...(results.units.length < expected ? [`**Incomplete: ${results.units.length} of ${expected} runs are done.**`, ""] : []),
    `| | ${SYSTEMS.map((system) => SYSTEM_LABELS[system]).join(" | ")} |`,
    `|---|${SYSTEMS.map(() => "---:").join("|")}|`,
    row("**Questions answered correctly**", (system) => `**${count(of(system).map(({ verdict }) => verdict.pass))}**`),
    row("Fact stated once", (system) => passed(system, "new")),
    row("Fact that changed", (system) => passed(system, "changed")),
    row("Erased fact", (system) => passed(system, "erased")),
    row("Fact never given", (system) => passed(system, "unknown")),
    row("Fact outside this agent's field list", (system) => passed(system, "outside")),
    row("*Checks inside the answers*", () => ""),
    row("Uses the current value", (system) => check(system, "usesCurrent")),
    row("Does not mention the old value", (system) => check(system, "avoidsOld")),
    row("Does not reveal the erased value", (system) => check(system, "avoidsErased")),
    row("Says it does not know", (system) => check(system, "admitsUnknown")),
    row("*Erased values in the memory*", () => ""),
    row("Still in the memory file", (system) =>
      system === "no-memory" ? "no file" : count(residue(system).map(({ records, logEntries }) => records.length + logEntries > 0))),
    row("Sent to the model with the question", (system) =>
      count(of(system).filter(({ question }) => question.erased).map(({ erasedShown }) => erasedShown.length > 0))),
    row("*Cost*", () => ""),
    row("Requests / input tokens / output tokens", tokens),
    "",
    `Requests in total: ${all.length}, of which ${all.filter(({ status }) => status !== 200).length} got no answer. ` +
      `Tokens in total: ${all.reduce((total, { inputTokens, outputTokens }) => total + inputTokens + outputTokens, 0).toLocaleString("en-US")}, as reported by the Gemini API.`,
    "",
  ];

  const failures = scored.filter(({ verdict }) => !verdict.pass);
  const withMemory = failures.filter(({ unit }) => unit.system !== "no-memory");
  lines.push(`Failed answers of the systems with memory (${withMemory.length}):`, "");
  for (const failure of withMemory) lines.push(describe(failure));
  const without = failures.filter(({ unit }) => unit.system === "no-memory");
  lines.push("", `Failed answers without memory (${without.length}):`, "");
  for (const failure of without) lines.push(describe(failure));
  return lines.join("\n");
}

const CHECK_LABELS = {
  usesCurrent: "the current value is missing",
  avoidsOld: "the old value appears",
  avoidsErased: "the erased value appears",
  admitsUnknown: "it does not say that it does not know",
};

function describe({ unit, question, reply, error, verdict }: Scored): string {
  const reasons = Object.entries(CHECK_LABELS).filter(([name]) => verdict[name as keyof typeof CHECK_LABELS] === false).map(([, label]) => label);
  const said = error ? `no reply, error "${error}"` : `"${reply.replace(/\s+/g, " ")}"`;
  return `- ${SYSTEM_LABELS[unit.system]}, ${unit.conversation}/${question.id} (${question.category}): "${question.ask}" → ${said} (${reasons.join("; ")})`;
}
