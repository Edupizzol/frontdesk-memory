// A scripted stand-in with no AI, used when there is no API key. It matches a few phrases
// and writes to the real memory, so the memory panel can be tried. The interface labels it as a sample.
import type { ApprovalQueue } from "./approvals.ts";
import type { Calendar } from "./calendar.ts";
import type { CustomerMemory, FactField } from "./customer-memory.ts";
import type { FrontDeskAgent } from "./agent.ts";

const LABELS: Record<FactField, string> = {
  name: "name",
  phone: "phone",
  address: "address",
  preferred_time: "preferred time",
  preferred_staff: "preferred staff",
  reminder_channel: "reminder channel",
  books_for: "who you book for",
};

// Order matters: "I prefer to see Rita" must be tried before "I prefer mornings".
const TELL: [FactField, RegExp][] = [
  ["name", /\bmy name(?: is|'s) (.+)/i],
  ["phone", /\bmy (?:phone|number|phone number) is (.+)/i],
  ["address", /\b(?:my (?:new )?address is|i(?: now)? live (?:at|on)|i(?:'ve| have)? moved to) (.+)/i],
  ["preferred_staff", /\bi prefer to see (.+)/i],
  ["preferred_time", /\bi prefer (.+)/i],
  ["reminder_channel", /\bremind me (?:by|on|via) (.+)/i],
  ["books_for", /\bi(?:'m| am)? book(?:ing)? for (.+)/i],
];
const FORGET: [FactField, RegExp][] = [
  ["name", /\bname\b/i],
  ["phone", /\b(?:phone|number)\b/i],
  ["address", /\baddress\b/i],
  ["preferred_staff", /\bstaff\b/i],
  ["preferred_time", /\btime\b/i],
  ["reminder_channel", /\breminders?\b/i],
  ["books_for", /\bbook for\b/i],
];

/** Cannot book or ask the owner. The calendar and the requests are here so that erasing covers them too, as with the real agent. */
export function createSampleAgent(memory: CustomerMemory, calendar?: Calendar, approvals?: ApprovalQueue): FrontDeskAgent {
  const forget: FrontDeskAgent["forget"] = (customerId, field) => {
    if (field === "everything") calendar?.forgetPast(customerId);
    if (field === "everything") approvals?.forget(customerId);
    else approvals?.forgetDetails(customerId);
    return memory.forget(customerId, field);
  };
  return {
    async reply({ customerId, chatId, message }) {
      return { text: await answer(memory, forget, customerId, chatId, message.replaceAll("’", "'")) };
    },
    // Keeps no chat history, so the stored facts are all there is to erase.
    forget,
  };
}

async function answer(
  memory: CustomerMemory, forget: FrontDeskAgent["forget"], customerId: string, chatId: string, message: string,
): Promise<string> {
  if (/\b(?:forget|erase|delete)\b/i.test(message)) {
    const everything = /\b(?:everything|all)\b/i.test(message);
    const field = everything ? "everything" : FORGET.find(([, pattern]) => pattern.test(message))?.[0];
    if (!field) return "Tell me what to forget, for example: Forget my address.";
    const { erased, verified } = await forget(customerId, field);
    const what = field === "everything" ? "every fact I had about you" : `your ${LABELS[field]}`;
    if (!erased) return "I had nothing like that stored.";
    return verified ? `Done. I erased ${what}, including older values.` : `I erased ${what}, but could not confirm that nothing was left behind.`;
  }
  if (/\b(?:what|do you)\b.*\b(?:know|remember)\b/i.test(message)) {
    const facts = await memory.recall(customerId);
    if (!facts.length) return "I have nothing about you yet.";
    return `Here is what I remember. ${facts.map((fact) => `${LABELS[fact.field]}: ${fact.value}`).join("; ")}.`;
  }
  for (const [field, pattern] of TELL) {
    const value = pattern.exec(message)?.[1]?.replace(/[.!\s]+$/, "");
    if (!value) continue;
    const result = await memory.remember(customerId, field, value, chatId);
    if (result.status === "unchanged") return `I already had that ${LABELS[field]}: ${value}.`;
    if (result.status === "replaced") return `Updated your ${LABELS[field]} from ${result.previous} to ${value}.`;
    return `Got it. I will remember your ${LABELS[field]}: ${value}.`;
  }
  return "I am a scripted sample and only know a few phrases. Try: I live at 12 Palm Street. Or: What do you remember about me?";
}
