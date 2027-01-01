import { readFileSync } from "node:fs";

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Exceptions only the owner can grant. A closed list, so code can enforce each one. */
export const APPROVAL_ACTIONS = ["discount", "out_of_hours"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export interface Service {
  id: string;
  name: string;
  durationMinutes: number;
}

/** Local times as "HH:MM", within one day. */
export interface OpenPeriod {
  opens: string;
  closes: string;
}

export interface BusinessProfile {
  id: string;
  name: string;
  /** IANA name, such as "America/Sao_Paulo". Opening hours are in this zone. */
  timeZone: string;
  services: Service[];
  /** Periods in time order. An empty list means closed all day. */
  openingHours: Record<Weekday, OpenPeriod[]>;
  /** Exceptions a customer may request from the owner. One left out is refused, never granted freely. */
  ownerApproval: ApprovalAction[];
  /** Subjects the agent must not answer, such as clinical questions. */
  humanTopics: string[];
}

/** Read and check a profile. Throws an error that names the file and the field to fix. */
export function loadBusinessProfile(filePath: string): BusinessProfile {
  try {
    return parseProfile(JSON.parse(readFileSync(filePath, "utf8")));
  } catch (error) {
    const reason = error instanceof SyntaxError ? `is not valid JSON: ${error.message}` : (error as Error).message;
    throw new Error(`Business profile ${filePath}: ${reason}`, { cause: error });
  }
}

/** The profile as compact prompt text. The business name is left out because the agent receives it separately. */
export function profileInstructions(profile: BusinessProfile): string {
  const services = profile.services.map((service) => `${service.name} (${service.durationMinutes} min)`);
  const label = (action: ApprovalAction) => action.replaceAll("_", "-");
  const refused = APPROVAL_ACTIONS.filter((action) => !profile.ownerApproval.includes(action));

  const lines = [
    `Services: ${services.join(", ")}. Offer nothing else.`,
    `Hours (${profile.timeZone}): ${describeHours(profile.openingHours)}.`,
  ];
  if (profile.ownerApproval.length) {
    lines.push(`Only the owner can approve: ${profile.ownerApproval.map(label).join(", ")}. Never approve or promise these.`);
  }
  if (refused.length) lines.push(`Not available: ${refused.map(label).join(", ")}.`);
  if (profile.humanTopics.length) {
    lines.push(`Never answer or advise on: ${profile.humanTopics.join("; ")}. Say a person on the team must handle it.`);
  }
  return lines.join("\n");
}

/** Joins neighbouring days with equal hours, as in "Mon-Fri 09:00-18:00; Sat-Sun closed". */
function describeHours(hours: BusinessProfile["openingHours"]): string {
  const groups: { first: string; last: string; text: string }[] = [];
  for (const day of WEEKDAYS) {
    const name = day[0]!.toUpperCase() + day.slice(1, 3);
    const text = hours[day].map(({ opens, closes }) => `${opens}-${closes}`).join(", ") || "closed";
    const previous = groups.at(-1);
    if (previous?.text === text) previous.last = name;
    else groups.push({ first: name, last: name, text });
  }
  return groups.map(({ first, last, text }) => `${first === last ? first : `${first}-${last}`} ${text}`).join("; ");
}

function parseProfile(raw: unknown): BusinessProfile {
  const profile = readObject(raw, "", [
    "id", "name", "timeZone", "services", "openingHours", "ownerApproval", "humanTopics",
  ]);
  return {
    id: readId(profile.id, "id"),
    name: readText(profile.name, "name"),
    timeZone: readTimeZone(profile.timeZone, "timeZone"),
    services: readServices(profile.services, "services"),
    openingHours: readOpeningHours(profile.openingHours, "openingHours"),
    ownerApproval: readList(profile.ownerApproval, "ownerApproval", readApprovalAction),
    humanTopics: readList(profile.humanTopics, "humanTopics", readText),
  };
}

function readServices(raw: unknown, field: string): Service[] {
  const services = readList(raw, field, (item, itemField) => {
    const service = readObject(item, itemField, ["id", "name", "durationMinutes"]);
    return {
      id: readId(service.id, `${itemField}.id`),
      name: readText(service.name, `${itemField}.name`),
      durationMinutes: readDuration(service.durationMinutes, `${itemField}.durationMinutes`),
    };
  });
  if (!services.length) fail(field, "must have at least one service");
  services.forEach(({ id }, index) => {
    const first = services.findIndex((service) => service.id === id);
    if (first !== index) fail(`${field}[${index}].id`, `repeats "${id}", already used by ${field}[${first}]`);
  });
  return services;
}

function readOpeningHours(raw: unknown, field: string): BusinessProfile["openingHours"] {
  const hours = readObject(raw, field, WEEKDAYS);
  const days = WEEKDAYS.map((day) => [day, readPeriods(hours[day], `${field}.${day}`)]);
  return Object.fromEntries(days);
}

function readPeriods(raw: unknown, field: string): OpenPeriod[] {
  const periods = readList(raw, field, (item, itemField) => {
    const period = readObject(item, itemField, ["opens", "closes"]);
    const opens = readTime(period.opens, `${itemField}.opens`);
    const closes = readTime(period.closes, `${itemField}.closes`);
    // "HH:MM" text sorts in time order, so it can be compared directly.
    if (closes <= opens) fail(`${itemField}.closes`, `must be later than opens (${opens}), got ${closes}`);
    return { opens, closes };
  });
  periods.forEach(({ opens }, index) => {
    const previous = periods[index - 1];
    if (previous && opens < previous.closes) {
      fail(`${field}[${index}]`, `overlaps or comes before the previous period (${previous.opens}-${previous.closes})`);
    }
  });
  return periods;
}

/** Checks for exactly these keys, so a misspelled field is reported instead of ignored. */
function readObject<K extends string>(raw: unknown, field: string, keys: readonly K[]): Record<K, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail(field || "the whole file", `must be an object, got ${show(raw)}`);
  }
  const prefix = field && `${field}.`;
  for (const key of Object.keys(raw)) {
    if (!(keys as readonly string[]).includes(key)) {
      fail(prefix + key, `is not a known field; expected ${keys.join(", ")}`);
    }
  }
  for (const key of keys) if (!Object.hasOwn(raw, key)) fail(prefix + key, "is missing");
  return raw as Record<K, unknown>;
}

function readList<T>(raw: unknown, field: string, readItem: (item: unknown, field: string) => T): T[] {
  if (!Array.isArray(raw)) fail(field, `must be a list, got ${show(raw)}`);
  return raw.map((item, index) => readItem(item, `${field}[${index}]`));
}

function readText(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !raw.trim()) fail(field, `must be non-empty text, got ${show(raw)}`);
  return raw.trim();
}

function readId(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(raw)) {
    fail(field, `must use lowercase letters, digits and single hyphens, got ${show(raw)}`);
  }
  return raw;
}

function readDuration(raw: unknown, field: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 1440) {
    fail(field, `must be a whole number of minutes from 1 to 1440, got ${show(raw)}`);
  }
  return raw;
}

function readTime(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
    fail(field, `must be a 24-hour time such as "09:00", got ${show(raw)}`);
  }
  return raw;
}

function readTimeZone(raw: unknown, field: string): string {
  const zone = readText(raw, field);
  try {
    // Intl also accepts offsets such as "-03:00", which ignore daylight saving changes.
    if (/^[+-]/.test(zone)) throw new RangeError();
    new Intl.DateTimeFormat("en", { timeZone: zone });
  } catch {
    fail(field, `must be an IANA time zone such as "America/Sao_Paulo", got ${show(raw)}`);
  }
  return zone;
}

function readApprovalAction(raw: unknown, field: string): ApprovalAction {
  const action = APPROVAL_ACTIONS.find((known) => known === raw);
  if (!action) fail(field, `must be one of ${APPROVAL_ACTIONS.join(", ")}, got ${show(raw)}`);
  return action;
}

function show(value: unknown): string {
  return JSON.stringify(value);
}

function fail(field: string, problem: string): never {
  throw new Error(`${field} ${problem}`);
}
