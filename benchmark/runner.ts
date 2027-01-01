// Plays one conversation through one system and keeps everything needed to check the verdicts later.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { FileMemoryStore } from "@future-agi/omega-memory";
import type { BusinessProfile } from "../src/business-profile.ts";
import type { Recorder, ToolCallRecord } from "./recorder.ts";
import { contains, type Conversation } from "./score.ts";
import { memoryFile, openSystem, type SystemName } from "./systems.ts";

export interface Exchange {
  message: string;
  reply: string;
  /** Set when the system failed to answer although the model did. Counted as a wrong answer. */
  error?: string;
  toolCalls: ToolCallRecord[];
}

/** One erased value and where it was still found in the memory file, read back through Omega. */
export interface Residue {
  value: string;
  records: { scope: string; content: string }[];
  /** Entries of the store's own change log that still hold it. */
  logEntries: number;
}

export interface UnitResult {
  conversation: string;
  system: SystemName;
  /** Empty for "no-memory": nothing said in another chat can reach its question. */
  chats: Exchange[][];
  /** Measured after the last chat and before the first question. */
  residue: Residue[];
  answers: (Exchange & {
    question: string;
    /** Erased values found in what was sent to the model while it answered. */
    erasedShown: string[];
  })[];
}

/** The model did not answer, so the run says nothing about the system. It is discarded and repeated later. */
export class Interrupted extends Error {}

export async function runUnit(
  conversation: Conversation,
  system: SystemName,
  profile: BusinessProfile,
  provider: ModelProvider,
  recorder: Recorder,
): Promise<UnitResult> {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-benchmark-"));
  try {
    // Opened again for every chat, as after a restart, so only the file can carry a fact from one chat to the next.
    const open = () => openSystem(system, { dir, customerId: `customer-${conversation.id}`, profile, provider });

    const say = async (chat: Awaited<ReturnType<typeof open>>, chatId: string, message: string): Promise<Exchange> => {
      recorder.startMessage();
      try {
        const reply = await chat.say(chatId, message);
        if (recorder.lastFailed) throw new Interrupted("The last model request failed");
        return { message, reply, toolCalls: recorder.toolCalls };
      } catch (error) {
        if (recorder.lastFailed || error instanceof Interrupted) throw new Interrupted((error as Error).message);
        return { message, reply: "", error: (error as Error).message, toolCalls: recorder.toolCalls };
      }
    };

    const chats: Exchange[][] = [];
    for (const [index, messages] of system === "no-memory" ? [] : conversation.chats.entries()) {
      const chat = await open();
      const exchanges: Exchange[] = [];
      for (const message of messages) exchanges.push(await say(chat, `chat-${index + 1}`, message));
      chats.push(exchanges);
    }

    const residue = await findResidue(memoryFile(dir), conversation.erased);

    const answers: UnitResult["answers"] = [];
    for (const question of conversation.questions) {
      const exchange = await say(await open(), `question-${question.id}`, question.ask);
      const sent = recorder.bodies.join("\n");
      answers.push({ question: question.id, ...exchange, erasedShown: (question.erased ?? []).filter((value) => contains(sent, value)) });
    }
    return { conversation: conversation.id, system, chats, residue, answers };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The file is encrypted, so its bytes prove nothing. Both systems with memory use this store, and it is read the same way for both. */
export async function findResidue(file: string, erased: string[]): Promise<Residue[]> {
  if (!existsSync(file)) return erased.map((value) => ({ value, records: [], logEntries: 0 }));
  const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
  const records = await store.list();
  const log = await store.listOperations();
  return erased.map((value) => ({
    value,
    records: records.filter((record) => contains(JSON.stringify(record), value)).map(({ scope, content }) => ({ scope, content })),
    logEntries: log.filter((entry) => contains(JSON.stringify(entry), value)).length,
  }));
}
