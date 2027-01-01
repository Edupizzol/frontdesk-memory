import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BusinessProfile, Service } from "./business-profile.ts";
import { TimeZoneClock, addDays, daysBetween, isDate, isTime, weekdayOf, type LocalTime } from "./local-time.ts";

const MINUTE = 60_000;
const ROUND_TO = 15 * MINUTE;
const MAX_RANGE_DAYS = 14;
const MAX_DAYS_AHEAD = 365;
// Keeps one customer from filling the calendar, and the list in the agent's prompt short.
const MAX_UPCOMING = 10;

/** Everything that is stored. Facts about the person belong in CustomerMemory. */
interface StoredAppointment {
  id: string;
  customerId: string;
  serviceId: string;
  /** Instants in ISO format, in UTC. */
  start: string;
  end: string;
}

/** An appointment as its own customer sees it, in the business's local time. */
export interface Appointment extends LocalTime {
  id: string;
  serviceId: string;
  /** The service's name. */
  service: string;
  endTime: string;
}

export interface Slot extends LocalTime {
  /** Milliseconds since 1970. */
  start: number;
}

export interface SlotSearch {
  serviceId: string;
  /** First and last local date, both included. */
  date: string;
  toDate?: string;
  /** Earliest and latest local start, as "HH:MM", on each day. */
  earliest?: string;
  latest?: string;
  limit?: number;
}

/** Any start from one time to the other is free, both included. */
export interface FreeStarts {
  from: Slot;
  to: Slot;
}

export interface SlotResult {
  /** Suggestions, which follow one another without gaps. */
  slots: Slot[];
  /** Every free start, so a time that is not among the suggestions is not taken for a busy one. */
  starts: FreeStarts[];
  /** True when there are free slots beyond the ones returned. */
  more: boolean;
  /** False when the business is never open for this service at the times asked, whether busy or not. */
  withinHours: boolean;
}

/** Why a time was refused. "taken" says nothing about who holds it. */
export type Refusal =
  | { status: "in_the_past" }
  /** ownerMayApprove comes from the profile. Nothing was requested from the owner. */
  | { status: "outside_hours"; ownerMayApprove: boolean }
  | { status: "taken" };

/** The time is free, but customerChose said no, so nothing changed. */
export type NotChosen = { status: "not_chosen"; start: number };
/** Decides whether the customer really asked for this start. The model's word is not enough. */
export type CustomerChose = (start: number) => boolean;

export type BookResult =
  | { status: "booked" | "already_booked"; appointment: Appointment }
  | { status: "too_many_appointments" }
  | NotChosen
  | Refusal;
export type NotChangeable = { status: "not_found" } | { status: "already_started" };
export type RescheduleResult = { status: "rescheduled"; appointment: Appointment } | NotChangeable | NotChosen | Refusal;
export type CancelResult = { status: "cancelled"; appointment: Appointment } | NotChangeable;

/**
 * The calendar of one business, which takes one appointment at a time.
 *
 * Every method is synchronous on purpose: each one reads, checks and saves without giving way to another
 * request, so two customers cannot take the same time. This holds inside one server process only.
 */
export class Calendar {
  readonly services: readonly Service[];
  readonly #profile: BusinessProfile;
  readonly #filePath: string;
  readonly #clock: () => number;
  readonly #zone: TimeZoneClock;

  /** Throws when the file exists but cannot be used, instead of starting empty and booking over it. */
  constructor(profile: BusinessProfile, filePath: string, clock: () => number = Date.now) {
    this.services = profile.services;
    this.#profile = profile;
    this.#filePath = filePath;
    this.#clock = clock;
    this.#zone = new TimeZoneClock(profile.timeZone);
    this.#load();
  }

  get ownerMayApproveOutsideHours(): boolean {
    return this.#profile.ownerApproval.includes("out_of_hours");
  }

  now(): LocalTime {
    return this.#zone.toLocal(this.#clock());
  }

  findSlots({ serviceId, date, toDate = date, earliest, latest, limit = 6 }: SlotSearch): SlotResult {
    const length = this.#service(serviceId).durationMinutes * MINUTE;
    this.#checkDate(date);
    this.#checkDate(toDate);
    for (const time of [earliest, latest]) if (time !== undefined) checkTime(time);
    if (toDate < date) throw new Error("The last date is before the first date");
    if (earliest && latest && latest < earliest) throw new Error("The latest start is before the earliest start");
    const days = daysBetween(date, toDate) + 1;
    if (days > MAX_RANGE_DAYS) throw new Error(`Search at most ${MAX_RANGE_DAYS} days at a time`);
    if (toDate < this.now().date) throw new Error(`Those dates are in the past. Today is ${this.now().date}`);

    const busy = this.#load();
    const soonest = Math.ceil(this.#clock() / ROUND_TO) * ROUND_TO;
    // Over several days, each one gets a share, or the first day would use up the whole limit.
    const perDay = Math.max(2, Math.ceil(limit / days));
    const result: SlotResult = { slots: [], starts: [], more: false, withinHours: false };
    for (let day = date; day <= toDate; day = addDays(day, 1)) {
      let found = 0;
      for (const { opens, closes } of this.#openPeriods(day)) {
        const first = Math.max(opens, earliest ? this.#zone.firstInstantAt(day, earliest) : opens);
        const last = Math.min(closes - length, latest ? this.#zone.firstInstantAt(day, latest) : closes);
        if (first <= last) result.withinHours = true;
        let start = Math.max(first, soonest);
        while (start <= last) {
          const clash = findClash(busy, start, start + length);
          if (clash) {
            start = Date.parse(clash.end);
            continue;
          }
          const next = Math.min(...busy.map((held) => Date.parse(held.start)).filter((begins) => begins >= start + length));
          const end = Math.min(last, next - length);
          result.starts.push({ from: this.#slot(start), to: this.#slot(end) });
          for (; start <= end; start += length) {
            if (found === perDay || result.slots.length === limit) {
              result.more = true;
              break;
            }
            result.slots.push(this.#slot(start));
            found++;
          }
          // Past this stretch, either the day is over or the next appointment is in the way.
          start = end + 1;
        }
      }
    }
    return result;
  }

  /** The slots among these starts that can still be booked. */
  stillFree(serviceId: string, starts: number[]): Slot[] {
    const length = this.#service(serviceId).durationMinutes * MINUTE;
    const appointments = this.#load();
    return starts
      .filter((start) => !this.#refuse(appointments, start, start + length))
      .map((start) => this.#slot(start));
  }

  book(customerId: string, serviceId: string, date: string, time: string, customerChose: CustomerChose = () => true): BookResult {
    requireCustomer(customerId);
    const length = this.#service(serviceId).durationMinutes * MINUTE;
    const appointments = this.#load();
    const start = this.#startAt(date, time);

    const same = appointments.find(
      (held) => held.customerId === customerId && held.serviceId === serviceId && Date.parse(held.start) === start,
    );
    if (same) return { status: "already_booked", appointment: this.#view(same) };
    const refusal = this.#refuse(appointments, start, start + length);
    if (refusal) return refusal;
    if (this.upcoming(customerId).length >= MAX_UPCOMING) return { status: "too_many_appointments" };
    if (!customerChose(start)) return { status: "not_chosen", start };

    const appointment = { id: newId(appointments), customerId, serviceId, ...times(start, length) };
    this.#save([...appointments, appointment]);
    return { status: "booked", appointment: this.#view(appointment) };
  }

  /** Moves an appointment, keeping its service and length. When the new time is refused, nothing changes. */
  reschedule(customerId: string, appointmentId: string, date: string, time: string, customerChose: CustomerChose = () => true): RescheduleResult {
    const appointments = this.#load();
    const old = this.#ownToChange(appointments, customerId, appointmentId);
    if ("status" in old) return old;
    const start = this.#startAt(date, time);
    const length = Date.parse(old.end) - Date.parse(old.start);
    const others = appointments.filter((held) => held !== old);
    const refusal = this.#refuse(others, start, start + length);
    if (refusal) return refusal;
    if (!customerChose(start)) return { status: "not_chosen", start };

    const moved = { ...old, ...times(start, length) };
    this.#save([...others, moved]);
    return { status: "rescheduled", appointment: this.#view(moved) };
  }

  cancel(customerId: string, appointmentId: string): CancelResult {
    const appointments = this.#load();
    const old = this.#ownToChange(appointments, customerId, appointmentId);
    if ("status" in old) return old;
    this.#save(appointments.filter((held) => held !== old));
    return { status: "cancelled", appointment: this.#view(old) };
  }

  /** One customer's appointments that are not over yet, soonest first. */
  upcoming(customerId: string): Appointment[] {
    requireCustomer(customerId);
    return this.#load()
      .filter((held) => held.customerId === customerId && !this.#isOver(held))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .map((held) => this.#view(held));
  }

  /** True when any appointment, past or upcoming, holds this customer's id. */
  hasAppointments(customerId: string): boolean {
    requireCustomer(customerId);
    return this.#load().some((held) => held.customerId === customerId);
  }

  /** Erases the customer's finished appointments and returns how many there were. Upcoming ones stay. */
  forgetPast(customerId: string): number {
    requireCustomer(customerId);
    const appointments = this.#load();
    const kept = appointments.filter((held) => held.customerId !== customerId || !this.#isOver(held));
    if (kept.length < appointments.length) this.#save(kept);
    return appointments.length - kept.length;
  }

  #refuse(appointments: StoredAppointment[], start: number, end: number): Refusal | undefined {
    if (start < this.#clock()) return { status: "in_the_past" };
    const periods = this.#openPeriods(this.#zone.toLocal(start).date);
    if (!periods.some(({ opens, closes }) => opens <= start && end <= closes)) {
      return { status: "outside_hours", ownerMayApprove: this.ownerMayApproveOutsideHours };
    }
    return findClash(appointments, start, end) && { status: "taken" };
  }

  #slot(start: number): Slot {
    return { start, ...this.#zone.toLocal(start) };
  }

  #openPeriods(date: string): { opens: number; closes: number }[] {
    return this.#profile.openingHours[weekdayOf(date)].map(({ opens, closes }) => ({
      opens: this.#zone.firstInstantAt(date, opens),
      // When the clock repeats the closing time, the business closes at the second one.
      closes: this.#zone.instantsOf(date, closes).at(-1) ?? this.#zone.firstInstantAt(date, closes),
    }));
  }

  /** Another customer's appointment looks the same as one that does not exist. */
  #ownToChange(appointments: StoredAppointment[], customerId: string, id: string) {
    requireCustomer(customerId);
    const own = appointments.find((held) => held.id === id && held.customerId === customerId);
    if (!own || this.#isOver(own)) return { status: "not_found" } as const;
    if (Date.parse(own.start) <= this.#clock()) return { status: "already_started" } as const;
    return own;
  }

  #isOver({ end }: StoredAppointment): boolean {
    return Date.parse(end) <= this.#clock();
  }

  #service(serviceId: string): Service {
    const service = this.services.find(({ id }) => id === serviceId);
    if (!service) throw new Error(`Unknown service. Use one of: ${this.services.map(({ id }) => id).join(", ")}`);
    return service;
  }

  #startAt(date: string, time: string): number {
    this.#checkDate(date);
    checkTime(time);
    const start = this.#zone.instantsOf(date, time)[0];
    if (start === undefined) throw new Error(`The clock skips ${time} on ${date} because daylight saving starts. Choose another time`);
    return start;
  }

  #checkDate(date: string): void {
    if (!isDate(date)) throw new Error("A date must be a real day written as YYYY-MM-DD");
    if (daysBetween(this.now().date, date) > MAX_DAYS_AHEAD) throw new Error(`Dates can be at most ${MAX_DAYS_AHEAD} days ahead`);
  }

  #view({ id, serviceId, start, end }: StoredAppointment): Appointment {
    // The service may have left the profile after the booking.
    const service = this.services.find((known) => known.id === serviceId)?.name ?? serviceId;
    return { id, serviceId, service, ...this.#zone.toLocal(Date.parse(start)), endTime: this.#zone.toLocal(Date.parse(end)).time };
  }

  /** Read on every call, so two Calendar objects over the same file also agree. */
  #load(): StoredAppointment[] {
    let text: string;
    try {
      text = readFileSync(this.#filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const { business, appointments } = JSON.parse(text);
      if (business !== this.#profile.id) throw new Error(`it belongs to "${business}", not "${this.#profile.id}"`);
      if (!Array.isArray(appointments) || !appointments.every(isStoredAppointment)) throw new Error("an appointment is not valid");
      return appointments;
    } catch (error) {
      // JSON.parse quotes the file in its message, which would put customer ids in a log.
      const reason = error instanceof Error && !(error instanceof SyntaxError || error instanceof TypeError) ? error.message : "it is damaged";
      throw new Error(`Cannot use the calendar file ${this.#filePath}: ${reason}. Restore or move it; it was not changed.`);
    }
  }

  /** Writes a new file and renames it into place, so a crash leaves the old calendar or the new one, never half. */
  #save(appointments: StoredAppointment[]): void {
    const temporary = `${this.#filePath}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true, mode: 0o700 });
      rmSync(temporary, { force: true });
      const content = JSON.stringify({ business: this.#profile.id, appointments }, null, 2);
      writeFileSync(temporary, content, { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, this.#filePath);
    } catch (error) {
      // The message may reach the model, so it leaves out the file path.
      throw new Error("The calendar could not be saved, so nothing changed", { cause: error });
    }
  }
}

function findClash(appointments: StoredAppointment[], start: number, end: number): StoredAppointment | undefined {
  return appointments.find((held) => start < Date.parse(held.end) && Date.parse(held.start) < end);
}

function times(start: number, length: number): { start: string; end: string } {
  return { start: new Date(start).toISOString(), end: new Date(start + length).toISOString() };
}

/** Short, because the model has to repeat it. */
function newId(appointments: StoredAppointment[]): string {
  const id = randomUUID().slice(0, 8);
  return appointments.some((held) => held.id === id) ? newId(appointments) : id;
}

function checkTime(time: string): void {
  if (!isTime(time)) throw new Error("A time must be 24-hour and written as HH:MM");
}

function requireCustomer(customerId: string): void {
  if (!customerId.trim()) throw new Error("A customer id is required");
}

function isStoredAppointment(raw: unknown): raw is StoredAppointment {
  if (typeof raw !== "object" || raw === null) return false;
  const { id, customerId, serviceId, start, end } = raw as Record<string, unknown>;
  return [id, customerId, serviceId, start, end].every((value) => typeof value === "string" && value !== "")
    && Date.parse(start as string) < Date.parse(end as string);
}
