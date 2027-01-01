import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CustomerMemory, type FactField } from "../src/customer-memory.ts";

function tempFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "frontdesk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "memory.json");
}
const values = async (memory: CustomerMemory, customer: string) =>
  Object.fromEntries((await memory.recall(customer)).map((fact) => [fact.field, fact.value]));

/** Everything Omega wrote to disk, with the sealed store opened, so erasure is checked on the real bytes. */
function everythingOnDisk(file: string): string {
  const dir = join(file, "..");
  return readdirSync(dir).filter((name) => !name.endsWith(".key")).map((name) => {
    const raw = readFileSync(join(dir, name), "utf8");
    let sealed;
    try { sealed = JSON.parse(raw); } catch { return raw; }
    if (sealed?.omegaMemoryEncrypted !== 1) return raw;
    const key = Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from("omega-memory-file/v1"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8");
  }).join("\n");
}

test("remembers a customer in a new process", async (t) => {
  const file = tempFile(t);
  const code = `import { CustomerMemory } from ${JSON.stringify(new URL("../src/customer-memory.ts", import.meta.url).href)};
    await new CustomerMemory(process.argv[1]).remember("ana", "preferred_time", "mornings", "chat-1");`;
  execFileSync(process.execPath, ["--input-type=module", "-e", code, file]);
  const [fact] = await new CustomerMemory(file).recall("ana");
  assert.equal(fact?.value, "mornings");
  assert.equal(fact?.chatId, "chat-1");
});

test("a changed fact replaces the old one", async (t) => {
  const memory = new CustomerMemory(tempFile(t));
  assert.equal((await memory.remember("ana", "phone", "555-0100", "c1")).status, "stored");
  const changed = await memory.remember("ana", "phone", "555-0199", "c2");
  assert.deepEqual([changed.status, changed.previous], ["replaced", "555-0100"]);
  assert.deepEqual(await values(memory, "ana"), { phone: "555-0199" });
  assert.equal((await memory.remember("ana", "phone", " 555-0199 ", "c3")).status, "unchanged");
});

test("a fact can change back to an earlier value", async (t) => {
  const memory = new CustomerMemory(tempFile(t));
  for (const time of ["mornings", "evenings", "mornings"]) await memory.remember("ana", "preferred_time", time, "c");
  assert.deepEqual(await values(memory, "ana"), { preferred_time: "mornings" });
});

test("simultaneous changes leave one current value", async (t) => {
  const memory = new CustomerMemory(tempFile(t));
  await Promise.all(["A", "B", "C", "D"].map((staff) => memory.remember("ana", "preferred_staff", staff, "c")));
  assert.deepEqual(await values(memory, "ana"), { preferred_staff: "D" });
});

test("forgetting erases older values from disk and keeps other facts", async (t) => {
  const file = tempFile(t);
  const memory = new CustomerMemory(file);
  await memory.remember("ana", "address", "12 Palm Street", "c1");
  await memory.remember("ana", "address", "80 Lake Avenue", "c2");
  await memory.remember("ana", "name", "Ana", "c2");
  assert.match(everythingOnDisk(file), /12 Palm Street/, "control: the old value is on disk before erasure");
  assert.deepEqual(await memory.forget("ana", "address"), { erased: 2, verified: true });
  assert.doesNotMatch(everythingOnDisk(file), /Palm Street|Lake Avenue/);
  assert.deepEqual(await values(new CustomerMemory(file), "ana"), { name: "Ana" });
});

test("customers never see or erase each other's facts", async (t) => {
  const memory = new CustomerMemory(tempFile(t));
  await memory.remember("ana", "phone", "555-0100", "c1");
  await memory.remember("bob", "phone", "555-0200", "c2");
  await memory.forget("bob", "everything");
  assert.deepEqual(await values(memory, "bob"), {});
  assert.deepEqual(await values(memory, "ana"), { phone: "555-0100" });
});

test("refuses clinical details, empty values and missing customers", async (t) => {
  const memory = new CustomerMemory(tempFile(t));
  await assert.rejects(memory.remember("ana", "diagnosis" as FactField, "x", "c"), /does not store/);
  await assert.rejects(memory.remember("ana", "phone", "  ", "c"), /Empty value/);
  await assert.rejects(memory.recall(" "), /customer id/);
  assert.equal((await memory.remember("ana", "phone", "555-0100", "c")).status, "stored", "still works after a refusal");
});
