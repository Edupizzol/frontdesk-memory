import {
  FileMemoryStore,
  createBitemporalEnvelope,
  planSupersession,
  readBitemporalEnvelope,
  verifiablyDeleteMemory,
  withBitemporalEnvelope,
  type MemoryRecord,
} from "@future-agi/omega-memory";

/** What the front desk may remember. Anything else, such as clinical details, is refused. */
export const FACT_FIELDS = [
  "name",
  "phone",
  "address",
  "preferred_time",
  "preferred_staff",
  "reminder_channel",
  "books_for",
] as const;
export type FactField = (typeof FACT_FIELDS)[number];

export interface Fact {
  id: string;
  field: FactField;
  value: string;
  /** The chat in which the customer said it. */
  chatId: string;
  learnedAt: string;
}

export interface RememberResult {
  status: "stored" | "replaced" | "unchanged";
  fact: Fact;
  previous?: string;
}

export interface ForgetResult {
  /** Records erased, counting older values of the same fact. */
  erased: number;
  /** True only when every erased record was re-checked and no content was left behind. */
  verified: boolean;
}

export class CustomerMemory {
  readonly #store: FileMemoryStore;
  /** Runs writes one at a time, so two messages cannot both replace the same fact. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string) {
    // Phone and address are facts the customer chose to share, so they are kept; the file is encrypted by Omega.
    this.#store = new FileMemoryStore(filePath, { writeGate: { redactPii: false } });
  }

  /** Save a fact. A new value replaces the old one, which stops being recalled. */
  remember(customerId: string, field: FactField, rawValue: string, chatId: string): Promise<RememberResult> {
    return this.#write(async () => {
      requireCustomer(customerId);
      requireField(field);
      const value = rawValue.trim();
      if (!value) throw new Error(`Empty value for ${field}`);

      const held = (await this.#records(customerId, field)).filter(isCurrent);
      const latest = held.at(-1);
      if (latest && valueOf(latest) === value) return { status: "unchanged", fact: toFact(latest) };

      // A replacement must start strictly after what it replaces, even within the same millisecond.
      const now = Math.max(Date.now(), ...held.map((record) => validFrom(record) + 1));
      const at = new Date(now).toISOString();
      const envelope = createBitemporalEnvelope({ validFrom: at, recordedAt: at });
      const record = await this.#store.put({
        scope: "user",
        ownerId: customerId,
        content: `${field}: ${value}`,
        tags: [field],
        importance: 0.8,
        metadata: withBitemporalEnvelope({ chatId }, envelope),
      });
      for (const old of held) {
        const plan = planSupersession(
          { id: old.id, authority: "human", envelope: readBitemporalEnvelope(old.metadata)! },
          { id: record.id, authority: "human", envelope },
        );
        await this.#store.applyTemporalEnvelope(old.id, plan.heldEnvelope);
        await this.#store.applyTemporalEnvelope(record.id, plan.incomingEnvelope);
      }
      const fact = toFact(record);
      return latest ? { status: "replaced", fact, previous: valueOf(latest) } : { status: "stored", fact };
    });
  }

  /** Current facts only, at most one per field. Reading by field needs no model and no embeddings. */
  async recall(customerId: string): Promise<Fact[]> {
    requireCustomer(customerId);
    const byField = new Map<string, MemoryRecord>();
    for (const record of (await this.#records(customerId)).filter(isCurrent)) byField.set(record.tags[0]!, record);
    return [...byField.values()].map(toFact);
  }

  /** Erase a fact and every older value of it, or everything about the customer. */
  forget(customerId: string, field: FactField | "everything"): Promise<ForgetResult> {
    return this.#write(async () => {
      requireCustomer(customerId);
      if (field !== "everything") requireField(field);
      const records = await this.#records(customerId, field === "everything" ? undefined : field);
      let verified = true;
      for (const record of records) {
        const receipt = await verifiablyDeleteMemory(this.#store, record.id, { reason: "Customer asked to be forgotten" });
        verified &&= receipt.verified && !receipt.auditContentResidual;
      }
      return { erased: records.length, verified };
    });
  }

  /** One customer's records, oldest first. */
  async #records(customerId: string, field?: FactField): Promise<MemoryRecord[]> {
    const records = await this.#store.list("user");
    return records
      .filter((record) => record.ownerId === customerId && (!field || record.tags[0] === field))
      .sort((a, b) => validFrom(a) - validFrom(b));
  }

  #write<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}

function requireCustomer(customerId: string): void {
  if (!customerId.trim()) throw new Error("A customer id is required");
}

function requireField(field: string): void {
  if (!(FACT_FIELDS as readonly string[]).includes(field)) throw new Error(`The front desk does not store "${field}"`);
}

function isCurrent(record: MemoryRecord): boolean {
  return !readBitemporalEnvelope(record.metadata)?.supersededBy;
}

function validFrom(record: MemoryRecord): number {
  return Date.parse(readBitemporalEnvelope(record.metadata)?.validFrom ?? record.createdAt);
}

function valueOf(record: MemoryRecord): string {
  return record.content.slice(record.tags[0]!.length + 2);
}

function toFact(record: MemoryRecord): Fact {
  return {
    id: record.id,
    field: record.tags[0] as FactField,
    value: valueOf(record),
    chatId: String(record.metadata?.chatId ?? "unknown"),
    learnedAt: new Date(validFrom(record)).toISOString(),
  };
}
