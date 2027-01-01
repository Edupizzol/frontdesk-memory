// Starts the web page. Real parts replace the sample ones here as they are built.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createSampleApprovals } from "./approvals.ts";
import { createSampleProfiles } from "./business-profiles.ts";
import { CustomerMemory } from "./customer-memory.ts";
import { createSampleAgent } from "./sample-agent.ts";
import { createFrontDeskServer } from "./server.ts";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
const file = process.env.MEMORY_FILE ?? fileURLToPath(new URL("../.data/memory.json", import.meta.url));
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

const memory = new CustomerMemory(file);
const server = createFrontDeskServer({
  memory,
  agent: createSampleAgent(memory),
  agentIsSample: true,
  profiles: createSampleProfiles(),
  approvals: createSampleApprovals(),
  secureCookie: process.env.SECURE_COOKIE === "1",
});
server.on("error", (error) => {
  console.error(`Could not start: ${error.message}`);
  process.exitCode = 1;
});
server.listen(port, host, () => console.log(`Front desk open at http://${host}:${port}`));
