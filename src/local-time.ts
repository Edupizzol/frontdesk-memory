import { WEEKDAYS, type Weekday } from "./business-profile.ts";

// Converts between instants (milliseconds) and the wall clock of one IANA time zone, using only Intl.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface LocalTime {
  /** "YYYY-MM-DD" */
  date: string;
  /** "HH:MM", 24-hour */
  time: string;
  /** "Mon", "Tue"... */
  weekday: string;
}

export class TimeZoneClock {
  readonly #format: Intl.DateTimeFormat;

  constructor(timeZone: string) {
    this.#format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", weekday: "short",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
  }

  toLocal(instant: number): LocalTime {
    const part = Object.fromEntries(this.#format.formatToParts(instant).map(({ type, value }) => [type, value]));
    return { date: `${part.year}-${part.month}-${part.day}`, time: `${part.hour}:${part.minute}`, weekday: part.weekday! };
  }

  /**
   * The instants at which the local clock shows this time, in order. Usually one. None when the clock
   * skips it, as daylight saving starts, and two when the clock repeats it, as daylight saving ends.
   */
  instantsOf(date: string, time: string): number[] {
    return this.#candidates(date, time).filter((instant) => {
      const local = this.toLocal(instant);
      return local.date === date && local.time === time;
    });
  }

  /** The first instant at which the local clock has reached this time, even when it skips over it. */
  firstInstantAt(date: string, time: string): number {
    const exact = this.instantsOf(date, time)[0];
    if (exact !== undefined) return exact;
    let instant = this.#candidates(date, time)[0]!;
    while (stamp(this.toLocal(instant)) < `${date} ${time}`) instant += MINUTE;
    return instant;
  }

  /** The time read with the offsets in force a day before and a day after, which covers any clock change. */
  #candidates(date: string, time: string): number[] {
    const asUtc = Date.parse(`${date}T${time}Z`);
    const found = [asUtc - DAY, asUtc + DAY].map((near) => {
      const local = this.toLocal(near);
      return asUtc - (Date.parse(`${local.date}T${local.time}Z`) - near);
    });
    return [...new Set(found)].sort((a, b) => a - b);
  }
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY;
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[(new Date(date).getUTCDay() + 6) % 7]!;
}

export function isDate(text: string): boolean {
  // The round trip rejects days that do not exist, such as 2027-02-30.
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) && addDays(text, 0) === text;
}

export function isTime(text: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(text);
}

function stamp({ date, time }: LocalTime): string {
  return `${date} ${time}`;
}
