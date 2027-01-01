// A scripted walk through the memory core with a fictional customer. No AI model is called.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomerMemory } from "./customer-memory.ts";

const dir = mkdtempSync(join(tmpdir(), "frontdesk-demo-"));
const file = join(dir, "memory.json");
// Each step opens the file again, as a new chat would.
const show = async (title: string) => {
  const facts = await new CustomerMemory(file).recall("ana");
  console.log(`\n${title}`);
  if (!facts.length) console.log("  (nothing stored)");
  for (const fact of facts) console.log(`  ${fact.field}: ${fact.value}  [from ${fact.chatId}]`);
};
try {
  await new CustomerMemory(file).remember("ana", "preferred_time", "weekday mornings", "chat-1");
  await new CustomerMemory(file).remember("ana", "address", "12 Palm Street", "chat-1");
  await show("After the first chat");
  await new CustomerMemory(file).remember("ana", "address", "80 Lake Avenue", "chat-2");
  await show("After Ana moves");
  const { erased, verified } = await new CustomerMemory(file).forget("ana", "address");
  await show(`After "forget my address" (${erased} records erased, verified: ${verified})`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
