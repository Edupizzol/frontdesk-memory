// Starts the web page. Real parts replace the sample ones here as they are built.
import { existsSync, mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFrontDeskAgent, type FrontDeskAgent } from "./agent.ts";
import { ApprovalQueue, createSampleApprovals } from "./approvals.ts";
import { profileInstructions, type BusinessProfile } from "./business-profile.ts";
import { loadBusinessProfiles } from "./business-profiles.ts";
import { Calendar } from "./calendar.ts";
import { CustomerMemory } from "./customer-memory.ts";
import { createSampleAgent } from "./sample-agent.ts";
import { createFrontDeskServer } from "./server.ts";

/** One agent per business, with that business's own memory, calendar and requests to the owner. */
function createAgent(profile: BusinessProfile, memory: CustomerMemory, calendar: Calendar, approvals: ApprovalQueue, hasKey: boolean): FrontDeskAgent {
  if (!hasKey) return createSampleAgent(memory, calendar, approvals);
  return createFrontDeskAgent({ memory, calendar, approvals, businessName: profile.name, instructions: profileInstructions(profile) });
}

function start(): void {
  const hasKey = findKey();
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? 3000);
  const profilesDir = process.env.PROFILES_DIR ?? fileURLToPath(new URL("../profiles/", import.meta.url));
  const memoryDir = process.env.MEMORY_DIR ?? fileURLToPath(new URL("../.data/", import.meta.url));

  const profiles = loadBusinessProfiles(profilesDir);
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  const businesses = profiles.map((profile) => {
    // A file for each business, so no query can reach another one's customers.
    const memory = new CustomerMemory(join(memoryDir, `memory-${profile.id}.json`));
    const calendar = new Calendar(profile, join(memoryDir, `calendar-${profile.id}.json`));
    const queue = new ApprovalQueue({ profile, calendar, memory, filePath: join(memoryDir, `approvals-${profile.id}.json`) });
    return {
      id: profile.id, name: profile.name, memory,
      agent: createAgent(profile, memory, calendar, queue, hasKey),
      approvals: hasKey ? queue : createSampleApprovals(),
    };
  });

  const server = createFrontDeskServer({
    businesses,
    agentIsSample: !hasKey,
    secureCookie: process.env.SECURE_COOKIE === "1",
  });
  server.on("error", fail);
  server.listen(port, host, () => {
    console.log(hasKey ? "Agent: Gemini" : "Agent: scripted sample, because GEMINI_API_KEY is not set");
    console.log(`Front desk open at http://${host}:${(server.address() as AddressInfo).port}`);
  });
}

/** Looks in the environment, then in .env. Having neither is fine; a .env that cannot be read is not. */
function findKey(): boolean {
  // Checked first because Node reports an unreadable file as a missing one.
  if (existsSync(".env")) {
    try {
      process.loadEnvFile();
    } catch (error) {
      throw new Error(".env exists but could not be read. Check that it is a text file you have access to.", { cause: error });
    }
  }
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function fail(error: unknown): void {
  console.error(`Could not start: ${(error as Error).message}`);
  process.exitCode = 1;
}

try {
  start();
} catch (error) {
  fail(error);
}
