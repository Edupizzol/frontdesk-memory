// A terminal chat with the front desk: npm run chat -- <customer id>
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { createFrontDeskAgent, type FrontDeskAgent } from "./agent.ts";
import { CustomerMemory } from "./customer-memory.ts";

const customerId = process.argv[2]?.trim() || "guest";
const newChatId = () => `chat-${randomUUID().slice(0, 8)}`;

let agent: FrontDeskAgent;
try {
  mkdirSync(".data", { recursive: true });
  agent = createFrontDeskAgent({ memory: new CustomerMemory(".data/memory.json"), businessName: "the front desk demo" });
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

let chatId = newChatId();
console.log(`Customer "${customerId}", ${chatId}. Type /new for a new chat, /quit to leave.`);
const input = createInterface({ input: process.stdin, output: process.stdout, prompt: "you> " });
input.prompt();
for await (const line of input) {
  const message = line.trim();
  if (message === "/quit") break;
  if (message === "/new") {
    chatId = newChatId();
    console.log(`New chat: ${chatId}`);
  } else if (message) {
    try {
      console.log(`desk> ${(await agent.reply({ customerId, chatId, message })).text}`);
    } catch (error) {
      console.error(`Could not answer: ${(error as Error).message}`);
    }
  }
  input.prompt();
}
input.close();
