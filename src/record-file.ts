import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RecordFileOptions<T> {
  filePath: string;
  /** The id of the business the file belongs to. */
  business: string;
  /** What the file is called in an error, such as "calendar". */
  label: string;
  /** The name of the list inside the file, such as "appointments". */
  key: string;
  isValid: (raw: unknown) => raw is T;
}

/**
 * A list kept in one JSON file for one business. Synchronous on purpose: a caller can read, check and save
 * without giving way to another request.
 */
export class RecordFile<T> {
  readonly #options: RecordFileOptions<T>;

  constructor(options: RecordFileOptions<T>) {
    this.#options = options;
  }

  /** Read on every call, so two objects over the same file also agree. */
  load(): T[] {
    const { filePath, business, label, key, isValid } = this.#options;
    let text: string;
    try {
      text = readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const content = JSON.parse(text);
      if (content.business !== business) throw new Error(`it belongs to "${content.business}", not "${business}"`);
      const records: unknown = content[key];
      if (!Array.isArray(records) || !records.every(isValid)) throw new Error(`one of its ${key} is not valid`);
      return records;
    } catch (error) {
      // JSON.parse quotes the file in its message, which would put customer ids in a log.
      const reason = error instanceof Error && !(error instanceof SyntaxError || error instanceof TypeError) ? error.message : "it is damaged";
      throw new Error(`Cannot use the ${label} file ${filePath}: ${reason}. Restore or move it; it was not changed.`);
    }
  }

  /** Writes a new file and renames it into place, so a crash leaves the old list or the new one, never half. */
  save(records: T[]): void {
    const { filePath, business, label, key } = this.#options;
    const temporary = `${filePath}.tmp`;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      rmSync(temporary, { force: true });
      writeFileSync(temporary, JSON.stringify({ business, [key]: records }, null, 2), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, filePath);
    } catch (error) {
      // The message may reach the model, so it leaves out the file path.
      throw new Error(`The ${label} could not be saved, so nothing changed`, { cause: error });
    }
  }
}

/** Short, because the model has to repeat it. */
export function newId(records: { id: string }[]): string {
  const id = randomUUID().slice(0, 8);
  return records.some((held) => held.id === id) ? newId(records) : id;
}
