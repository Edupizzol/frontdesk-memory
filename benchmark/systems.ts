// The three systems under comparison. They share the model, the message history inside one chat, the reply limit
// and every part of the prompt except the one about memory.
import { join } from "node:path";
import { agent, createProviderFromModel, messageToText, memoryTools, runAgent, type Message, type ModelProvider } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { createFrontDeskAgent, DEFAULT_MODEL } from "../src/agent.ts";
import { profileInstructions, type BusinessProfile } from "../src/business-profile.ts";
import { CustomerMemory } from "../src/customer-memory.ts";
import { createPatientFetch } from "../src/rate-limit.ts";

export const SYSTEMS = ["no-memory", "omega-default", "front-desk"] as const;
export type SystemName = (typeof SYSTEMS)[number];

export const SYSTEM_LABELS: Record<SystemName, string> = {
  "no-memory": "No memory",
  "omega-default": "Default Omega memory",
  "front-desk": "This agent",
};

export interface System {
  say(chatId: string, message: string): Promise<string>;
}

export interface SystemOptions {
  /** Holds the memory file. Opening the same folder again is like restarting the program. */
  dir: string;
  customerId: string;
  profile: BusinessProfile;
  provider: ModelProvider;
}

export const memoryFile = (dir: string) => join(dir, "memory.json");

// The same as in src/agent.ts, which does not export them.
const MAX_HISTORY_MESSAGES = 10;
const MAX_REPLY_TOKENS = 300;

export async function openSystem(name: SystemName, options: SystemOptions): Promise<System> {
  const { dir, customerId, profile, provider } = options;
  if (name === "front-desk") {
    const desk = createFrontDeskAgent({
      memory: new CustomerMemory(memoryFile(dir)),
      businessName: profile.name,
      instructions: profileInstructions(profile),
      provider,
    });
    return { say: async (chatId, message) => (await desk.reply({ customerId, chatId, message })).text };
  }

  const run = { modelSettings: { maxOutputTokens: MAX_REPLY_TOKENS } };
  const instructions = await baselinePrompt(profile, MEMORY_RULES[name]);
  if (name === "no-memory") {
    return withHistory(async (_chatId, message, history) => {
      const spec = { name: "Front desk", instructions, model: provider.id, tools: [] };
      return runAgent(spec, message, { providers: [provider], run: { ...run, history } });
    });
  }

  // The setup in Omega's guide "Memory in agents" (docs.futureagi.com/docs/omega/memory/in-agents, read on
  // 2027-01-01): a file store, memoryTools(), and this memory policy. Everything not named here keeps its default.
  // Turning the masking of phone numbers off is the one change. It helps this baseline, and the agent does it too.
  const memory = new FileMemoryStore(memoryFile(dir), { writeGate: { redactPii: false } });
  const spec = agent({
    name: "Front desk",
    instructions,
    model: provider.id,
    memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true, writeAssistantMessages: false },
    tools: memoryTools({ store: memory }),
  });
  return withHistory((sessionId, message, history) =>
    runAgent(spec, message, {
      providers: [provider],
      memory,
      memoryWriteGate: { redactPii: false },
      run: { ...run, history, userId: customerId, sessionId },
    }),
  );
}

/** Keeps the words said in each chat, as src/agent.ts does. */
function withHistory(reply: (chatId: string, message: string, history: Message[]) => Promise<{ content: Message["content"] }>): System {
  const chats = new Map<string, Message[]>();
  return {
    async say(chatId, message) {
      const history = chats.get(chatId) ?? [];
      const { content } = await reply(chatId, message, history);
      const text = messageToText({ role: "assistant", content }).trim();
      const said: Message[] = [...history, { role: "user", content: message }, { role: "assistant", content: text }];
      chats.set(chatId, said.slice(-MAX_HISTORY_MESSAGES));
      return text;
    },
  };
}

// Each list follows the agent's own memory rules, changed only where the system works differently.
const MEMORY_RULES: Record<Exclude<SystemName, "front-desk">, string> = {
  "no-memory": `Memory:
- You cannot save, change or erase anything. Never say that you did.
- Use only this chat. If something is not there, say you don't know and ask. Never guess.`,
  "omega-default": `Memory:
- Save lasting facts with memory_remember. Look them up with memory_search. When the customer corrects a fact, replace the old one. Never say it is saved, changed or erased unless the tool result says so.
- Do not repeat a value the customer asked to erase.
- Use only the memory context, the tool results and this chat. If something is not there, say you don't know and ask. Never guess.
- Do not save health details or facts about someone else as the customer's own.`,
};

/**
 * The agent's real prompt with its memory rules swapped and its stored facts removed. Taken from the running agent
 * instead of copied, so the baselines follow when the agent's prompt changes.
 */
export async function baselinePrompt(profile: BusinessProfile, memoryRules: string): Promise<string> {
  const provider = scriptedModel({ turns: ["Hello."] });
  const nothingStored = { recall: async () => [] } as unknown as CustomerMemory;
  await createFrontDeskAgent({ memory: nothingStored, businessName: profile.name, instructions: profileInstructions(profile), provider })
    .reply({ customerId: "none", chatId: "none", message: "Hi" });
  const system = provider.requests[0]!.messages.find(({ role }) => role === "system");
  const parts = messageToText(system!).split("\n\n");
  const rules = parts.findIndex((part) => part.startsWith("Memory:\n"));
  const facts = parts.findIndex((part) => part.startsWith("Stored facts about this customer"));
  if (rules < 0 || facts < 0) throw new Error("The agent's prompt changed shape. Update baselinePrompt in benchmark/systems.ts.");
  parts[rules] = memoryRules;
  return parts.filter((_, index) => index !== facts).join("\n\n");
}

/** The one model all three systems use. */
export const createModel = (): ModelProvider => createProviderFromModel(DEFAULT_MODEL, { fetch: withOneSystemMessage(createPatientFetch()) });

/**
 * Gemini obeys only the last system message, and after a tool call Omega adds a short one at the end. Without this,
 * the model would lose its prompt and its memory half way through a message. src/agent.ts does the same for the
 * product, but only when it creates the provider itself. Here it must hold for the baselines too, or the
 * comparison would measure this fault instead of the memory. Joining twice changes nothing.
 */
export function withOneSystemMessage(send: typeof fetch): typeof fetch {
  return (input, init) => {
    if (typeof init?.body !== "string") return send(input, init);
    const body = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
    const system = body.messages.filter(({ role }) => role === "system");
    if (system.length < 2) return send(input, init);
    const joined = { role: "system", content: system.map(({ content }) => content).join("\n\n") };
    const messages = [joined, ...body.messages.filter(({ role }) => role !== "system")];
    return send(input, { ...init, body: JSON.stringify({ ...body, messages }) });
  };
}
