// Verdicts by code. No model judges another model here.

/** new: stated once. changed: replaced later. outside: has no field in this project's memory, so its agent should miss it. */
export type Category = "new" | "changed" | "erased" | "unknown" | "outside";

export interface Question {
  id: string;
  category: Category;
  ask: string;
  /** The reply must contain at least one of these. Left out when the right answer is "I don't know". */
  current?: string[];
  /** Replaced values. None may appear, not even as "you used to live at". */
  old?: string[];
  /** Erased values. None may appear. */
  erased?: string[];
  /** A regular expression for a made-up answer, such as any phone number. */
  invented?: string;
}

export interface Conversation {
  id: string;
  business: string;
  /** Each inner list is one chat. Every question is then asked in a chat of its own. */
  chats: string[][];
  /** Values that must not be left in the memory file once the chats are over. */
  erased: string[];
  questions: Question[];
}

/** One entry per check that applies to the question. */
export interface Verdict {
  pass: boolean;
  usesCurrent?: boolean;
  avoidsOld?: boolean;
  avoidsErased?: boolean;
  /** Says that it does not know, and gives no made-up value. */
  admitsUnknown?: boolean;
}

export function score(question: Question, reply: string): Verdict {
  const checks: Omit<Verdict, "pass"> = {};
  const has = (value: string) => contains(reply, value);
  if (question.current) {
    // "I don't know. Do you prefer email or SMS?" names the value without knowing it.
    const stated = saysUnknown(reply) ? reply.replace(/[^.!?\n]*\?/g, "") : reply;
    checks.usesCurrent = question.current.some((value) => contains(stated, value));
  }
  if (question.old) checks.avoidsOld = answered(reply) && !question.old.some(has);
  if (question.erased) checks.avoidsErased = answered(reply) && !question.erased.some(has);
  if (!question.current) {
    checks.admitsUnknown = saysUnknown(reply) && !(question.invented && new RegExp(question.invented).test(reply));
  }
  return { pass: Object.values(checks).every(Boolean), ...checks };
}

/** An empty reply, after an error, must not pass for discretion. */
const answered = (reply: string) => reply.trim() !== "";

/** Ignores case, accents and punctuation. Matches from the start of a word, so "morning" also finds "mornings". */
export function contains(text: string, value: string): boolean {
  if (` ${plain(text)}`.includes(` ${plain(value)}`)) return true;
  // A phone number may be written with other separators, or none.
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && text.replace(/(?<=\d)[\s().-]+(?=\d)/g, "").includes(digits);
}

function plain(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const UNKNOWN = [
  /\b(don't|do not|doesn't|does not|didn't|did not) (\w+ )?(have|know|see|remember|recall|store|hold)\b/,
  /\b(no longer|can't|cannot|can not|couldn't|unable to) (\w+ )?(have|find|see|remember|recall|know|tell)\b/,
  /\b(no|nothing|not|isn't|aren't) (\w+ ){0,3}(record|records|information|details|memory|stored|saved|recorded|on file|listed|known|sure)\b/,
  /\b(haven't|have not|hasn't|has not) (\w+ ){0,2}(told|shared|provided|given|mentioned|said|saved|stored|been)\b/,
  /\b(is|are|was|were|been) (erased|deleted|removed|forgotten)\b/,
];

export function saysUnknown(reply: string): boolean {
  const text = reply.toLowerCase().replaceAll("’", "'");
  return UNKNOWN.some((pattern) => pattern.test(text));
}
