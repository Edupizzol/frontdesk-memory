import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const shipped = fileURLToPath(new URL("../profiles/", import.meta.url));

// Replaces the network inside the started process: it prints what the model would receive and refuses it.
const noNetwork = `data:text/javascript,${encodeURIComponent(
  'globalThis.fetch = async (_url, init) => { console.log("MODEL " + init.body); return new Response("{}", { status: 400 }); };',
)}`;

/** Starts the real entry point in an empty folder, so a developer's own .env is never read. */
function start(t: TestContext, { env = {}, prepare }: { env?: Record<string, string>; prepare?: (dir: string) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-main-"));
  prepare?.(dir);
  const { GEMINI_API_KEY: _key, ...inherited } = process.env;
  const child = spawn(process.execPath, ["--import", noNetwork, main], {
    cwd: dir,
    env: { ...inherited, HOST: "127.0.0.1", PORT: "0", PROFILES_DIR: shipped, MEMORY_DIR: join(dir, "data"), ...env },
  });
  const output = { text: "" };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output.text += chunk));
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const url = new Promise<string>((resolve, reject) => {
    child.stdout.on("data", () => {
      const found = /open at (http:\S+)\n/.exec(output.text)?.[1];
      if (found) resolve(found);
    });
    void exited.then(() => reject(new Error(`Did not start: ${output.text}`)));
  });
  url.catch(() => undefined);
  return { dir, url, exited, output };
}

const businessesAt = async (url: string) => (await fetch(`${url}/api/businesses`)).json();

async function say(url: string, business: string, message: string) {
  const cookie = (await fetch(`${url}/api/state?business=${business}`)).headers.get("set-cookie")!.split(";")[0]!;
  return fetch(`${url}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: url, Cookie: cookie },
    body: JSON.stringify({ business, chat: 1, message }),
  });
}

test("without a key it starts with the labelled sample and one memory file per business", async (t) => {
  // An empty value is what a copied .env.example gives.
  const { dir, url, output } = start(t, { prepare: (folder) => writeFileSync(join(folder, ".env"), "GEMINI_API_KEY=\n") });
  assert.deepEqual(await businessesAt(await url), {
    agentIsSample: true,
    items: [
      { id: "dental-clinic", name: "Paper Lantern Dental Clinic" },
      { id: "pet-shop", name: "Button and Biscuit Pet Shop" },
    ],
  });
  assert.match(output.text, /scripted sample, because GEMINI_API_KEY is not set/);
  assert.ok(!output.text.includes("MODEL"), "the sample calls no model");
  await say(await url, "pet-shop", "My name is Ana");
  await say(await url, "dental-clinic", "My name is Ana");
  const files = readdirSync(join(dir, "data"));
  for (const id of ["pet-shop", "dental-clinic"]) assert.ok(files.includes(`memory-${id}.json`), files.join());
});

test("with a key in .env each business's model gets its own name, services and rules", async (t) => {
  const { url, output } = start(t, { prepare: (dir) => writeFileSync(join(dir, ".env"), "GEMINI_API_KEY=not-a-real-key\n") });
  assert.equal((await businessesAt(await url)).agentIsSample, false);
  const sentBy = async (business: string) => {
    output.text = "";
    const response = await say(await url, business, "What do you offer?");
    assert.equal(response.status, 502, "the stand-in network refuses every model request");
    assert.doesNotMatch(await response.text(), /not-a-real-key/);
    return /^MODEL .*$/m.exec(output.text)?.[0] ?? "";
  };
  const shop = await sentBy("pet-shop");
  assert.match(shop, /Button and Biscuit Pet Shop.*Nail trim.*complaints about a past visit.*Service ids: bath = Bath;/);
  assert.doesNotMatch(shop, /Cleaning/);
  const clinic = await sentBy("dental-clinic");
  assert.match(clinic, /Paper Lantern Dental Clinic.*Cleaning.*exam results.*Service ids: .*cleaning = Cleaning/);
  assert.doesNotMatch(clinic, /Nail trim/);
});

test("stops with a clear error for an invalid, repeated or missing profile", async (t) => {
  const refuses = async (files: (dir: string) => void, problem: RegExp) => {
    const { dir, exited, output } = start(t, {
      env: { PROFILES_DIR: "shops" },
      prepare: (folder) => { mkdirSync(join(folder, "shops")); files(join(folder, "shops")); },
    });
    assert.equal(await exited, 1);
    assert.match(output.text, problem);
    assert.doesNotMatch(output.text, /\n\s+at /, "no stack trace");
    assert.ok(!readdirSync(dir).includes("data"), "nothing is created");
  };
  const copy = (from: string, to: string) => copyFileSync(join(shipped, from), to);
  await refuses((dir) => { copy("pet-shop.json", join(dir, "a.json")); writeFileSync(join(dir, "b.json"), '{ "id": "b" }'); },
    /^Could not start: Business profile shops\/b\.json: name is missing\n$/);
  await refuses((dir) => { copy("pet-shop.json", join(dir, "a.json")); copy("pet-shop.json", join(dir, "b.json")); },
    /b\.json: id "pet-shop" is already used by another profile/);
  await refuses(() => undefined, /No business profiles \(\.json files\) in shops/);
});

test("stops when .env exists but cannot be read, instead of falling back to the sample", async (t) => {
  const { exited, output } = start(t, { prepare: (dir) => mkdirSync(join(dir, ".env")) });
  assert.equal(await exited, 1);
  assert.match(output.text, /^Could not start: \.env exists but could not be read/);
});

test("stops when a calendar file is damaged, instead of booking over it", async (t) => {
  const { exited, output } = start(t, {
    env: { MEMORY_DIR: "data" },
    prepare: (dir) => { mkdirSync(join(dir, "data")); writeFileSync(join(dir, "data", "calendar-pet-shop.json"), "{"); },
  });
  assert.equal(await exited, 1);
  assert.match(output.text, /^Could not start: Cannot use the calendar file .*calendar-pet-shop\.json: it is damaged/);
});
