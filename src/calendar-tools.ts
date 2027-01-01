import { tool, type JsonObject } from "@future-agi/omega-core";
import { askOwner } from "./approval-tools.ts";
import type { ApprovalQueue, NewRequest } from "./approvals.ts";
import type { Appointment, Calendar, FreeStarts, Refusal, Slot } from "./calendar.ts";
import { addDays, type LocalTime } from "./local-time.ts";

const MAX_SLOTS = 6;
const MAX_ALTERNATIVES = 3;

/** Times shown to the customer, kept as calendar data so "the first one" still works after the chat history is dropped. */
export interface Offer {
  serviceId: string;
  starts: number[];
}

export interface CalendarTurn {
  /** What the customer wrote in this message and the one before it. */
  heard: string;
  /** Starts offered in an earlier message, which the customer has had a chance to read. */
  offeredBefore: number[];
  /** Undefined when this turn offered nothing, null when the last offer was used. */
  offer?: Offer | null;
  /** True once an appointment was booked, moved or cancelled, whatever the model says next. */
  changed: boolean;
  /** True once a request to the owner was sent or withdrawn. */
  requestsChanged: boolean;
}

/**
 * The tools close over customerId, so the model cannot name another customer. With approvals, a time outside
 * opening hours that the customer chose becomes a request to the owner. Without it, nobody is asked.
 */
export function calendarTools(calendar: Calendar, customerId: string, turn: CalendarTurn, approvals?: ApprovalQueue) {
  const service = { type: "string", enum: calendar.services.map(({ id }) => id) };
  const date = { type: "string", description: "YYYY-MM-DD" };
  const time = { type: "string", description: "HH:MM" };

  const offer = (serviceId: string, slots: Slot[]) => {
    if (slots.length) turn.offer = { serviceId, starts: slots.map(({ start }) => start) };
    return byDay(slots);
  };
  // The model sometimes books another time on its own, so the customer must have named it or seen it before.
  const customerChose = (wanted: string) => (start: number) => turn.offeredBefore.includes(start) || namesTime(turn.heard, wanted);
  const askFirst = (start: number, serviceId: string | undefined, note = "This time is free, but the customer did not ask for it. Ask if they want it."): JsonObject => {
    // Counts as offered from the next message on, so a plain "yes" is then enough.
    if (serviceId) turn.offer = { serviceId, starts: [...new Set([...(turn.offer?.starts ?? []), start])] };
    return { status: "ask_customer_first", note: `Nothing was booked or moved. ${note}` };
  };
  const done = (status: string, appointment: Appointment) => {
    turn.changed = true;
    turn.offer = null;
    return { status, appointment: describe(appointment) };
  };
  /** Nothing was booked or moved. The note keeps the model from claiming otherwise. */
  const refused = (refusal: Refusal, serviceId: string | undefined, day: string, wanted: string, appointmentId?: string): JsonObject => {
    if (refusal.status === "outside_hours") {
      if (!approvals || !refusal.ownerMayApprove || !serviceId) return outsideHours(false);
      if (!customerChose(wanted)(refusal.start)) {
        return askFirst(refusal.start, serviceId, "This time is outside opening hours and the customer did not ask for it. Ask if they want it sent to the owner for approval.");
      }
      const request: NewRequest = { action: "out_of_hours", serviceId, date: day, time: wanted, ...(appointmentId && { appointmentId }) };
      return askOwner(approvals, customerId, request, () => { turn.requestsChanged = true; });
    }
    if (refusal.status === "in_the_past" || !serviceId) return { status: refusal.status, note: "Nothing was booked or moved." };
    const later = calendar.findSlots({ serviceId, date: day, earliest: wanted, limit: MAX_ALTERNATIVES });
    const { slots } = later.slots.length ? later : calendar.findSlots({ serviceId, date: day, limit: MAX_ALTERNATIVES });
    return { status: refusal.status, free_that_day: offer(serviceId, slots) };
  };

  const findSlots = tool({
    name: "find_slots",
    description: `List free times for a service on a date, or up to to_date. earliest and latest limit the start time, for a part of the day. any_start covers every free start, as "from-to"; suggestions are only examples, so other times in any_start are free too.`,
    inputSchema: {
      type: "object",
      properties: { service, date, to_date: date, earliest: time, latest: time },
      required: ["service", "date"],
      additionalProperties: false,
    },
    annotations: { readOnly: true },
    async execute(args: { service: string; date: string; to_date?: string; earliest?: string; latest?: string }): Promise<JsonObject> {
      const { slots, starts, withinHours } = calendar.findSlots({
        serviceId: args.service, date: args.date, toDate: args.to_date, earliest: args.earliest, latest: args.latest, limit: MAX_SLOTS,
      });
      if (!withinHours) return outsideHours(approvals !== undefined && calendar.ownerMayApproveOutsideHours);
      if (!slots.length) return { status: "no_free_times" };
      return { any_start: rangesByDay(starts), suggestions: offer(args.service, slots) };
    },
  });

  const book = tool({
    name: "book",
    description: "Book the exact time the customer asked for or accepted. It is booked only if the status is booked or already_booked. A time outside opening hours may become a request to the owner.",
    inputSchema: {
      type: "object",
      properties: { service, date, time },
      required: ["service", "date", "time"],
      additionalProperties: false,
    },
    async execute(args: { service: string; date: string; time: string }) {
      const result = calendar.book(customerId, args.service, args.date, args.time, { customerChose: customerChose(args.time) });
      if ("appointment" in result) return done(result.status, result.appointment);
      if (result.status === "too_many_appointments") return { status: result.status };
      if (result.status === "not_chosen") return askFirst(result.start, args.service);
      return refused(result, args.service, args.date, args.time);
    },
  });

  const reschedule = tool({
    name: "reschedule",
    description: "Move one of this customer's appointments to a time they chose. Unless the status is rescheduled, the old time stays.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, date, time },
      required: ["id", "date", "time"],
      additionalProperties: false,
    },
    async execute(args: { id: string; date: string; time: string }) {
      const result = calendar.reschedule(customerId, args.id, args.date, args.time, { customerChose: customerChose(args.time) });
      if ("appointment" in result) return done(result.status, result.appointment);
      if (result.status === "not_found" || result.status === "already_started") return { status: result.status };
      const held = calendar.upcoming(customerId).find(({ id }) => id === args.id)?.serviceId;
      // The service may have left the profile since, and then there are no times to suggest for it.
      const serviceId = calendar.services.find(({ id }) => id === held)?.id;
      if (result.status === "not_chosen") return askFirst(result.start, serviceId);
      return refused(result, serviceId, args.date, args.time, args.id);
    },
  });

  const cancel = tool({
    name: "cancel",
    description: "Cancel one of this customer's appointments, or withdraw a pending request to the owner, only when they clearly ask.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    async execute({ id }: { id: string }): Promise<JsonObject> {
      const result = calendar.cancel(customerId, id);
      if ("appointment" in result) return done(result.status, result.appointment);
      const withdrawn = approvals?.withdraw(customerId, id);
      if (!withdrawn) return { status: result.status };
      turn.requestsChanged = true;
      return { status: "request_withdrawn", request: withdrawn.request };
    },
  });

  return [findSlots, book, reschedule, cancel];
}

/** The state of the calendar for the prompt, read fresh for every message. */
export function calendarPrompt(calendar: Calendar, customerId: string, offer?: Offer): string {
  const now = calendar.now();
  // Small models often get the weekday of a date wrong, so the next week is spelled out.
  const week = [1, 2, 3, 4, 5, 6, 7].map((days) => dayLabel(addDays(now.date, days)));
  const services = calendar.services.map(({ id, name }) => `${id} = ${name}`);
  const appointments = calendar.upcoming(customerId).map((appointment) => `[id ${appointment.id}] ${describe(appointment)}`);
  const offered = offer ? Object.entries(byDay(calendar.stillFree(offer.serviceId, offer.starts))) : [];
  return [
    `Calendar, in local time:
- Only this section and tool results are current; older chat messages may not be. Never say a time is free, booked, moved or cancelled without them.
- To suggest times, call find_slots. Turn a stored preferred_time into a date and a range of hours, unless the customer asks for something else.
- If the customer names a time, book exactly that time when it is free. Never book another time before they accept it. Always tell them the weekday, date and time.
- needs_owner_approval means nothing was booked and nobody asked the owner yet. If the customer wants one exact time, call book with it: that asks the owner.`,
    `Now: ${now.weekday} ${now.date} ${now.time}. Next days: ${week.join(", ")}.`,
    `Service ids: ${services.join("; ")}.`,
    `This customer's upcoming appointments: ${appointments.join("; ") || "none"}.`,
    offered.length && `Times last offered for ${offer!.serviceId}, still free: ${offered.map(([day, free]) => `${day} ${free.join(", ")}`).join("; ")}.`,
  ].filter(Boolean).join("\n");
}

/** Written by code, for when the model's own words cannot be used. */
export function upcomingText(calendar: Calendar, customerId: string): string {
  return `Your upcoming appointments are now: ${calendar.upcoming(customerId).map(describe).join("; ") || "none"}.`;
}

function describe({ service, weekday, date, time, endTime }: Appointment): string {
  return `${service}, ${weekday} ${date} ${time}-${endTime}`;
}

/** No request exists yet, and the result must not suggest that one does. */
function outsideHours(ownerMayApprove: boolean) {
  return ownerMayApprove
    ? { status: "needs_owner_approval", note: "Outside opening hours. Nothing was booked and the owner was not asked. For one exact time, book asks the owner." }
    : { status: "not_available", note: "Outside opening hours. Nothing was booked." };
}

/** Groups by day to repeat each date once: {"Tue 2027-01-05": ["13:30", "14:10"]}. */
function byDay(slots: LocalTime[]): Record<string, string[]> {
  const days: Record<string, string[]> = {};
  for (const { weekday, date, time } of slots) (days[`${weekday} ${date}`] ??= []).push(time);
  return days;
}

function rangesByDay(starts: FreeStarts[]): Record<string, string[]> {
  const days: Record<string, string[]> = {};
  for (const { from, to } of starts) {
    (days[`${from.weekday} ${from.date}`] ??= []).push(from.start === to.start ? from.time : `${from.time}-${to.time}`);
  }
  return days;
}

/**
 * True when the text contains this "HH:MM" time in digits: 9, 9h, 9:20, 9h20, 3pm, 15:00. Times in words
 * are not recognised, which only costs the customer one more question. Dates such as 9/1 do not count.
 */
export function namesTime(text: string, time: string): boolean {
  const [hour, minute] = time.split(":").map(Number);
  return [...text.matchAll(/(?<![\d/:.-])(\d{1,2})(?:[:.h](\d{2}))?(?![\d/-])(?:\s*([ap])\.?m\b)?/gi)].some(([, h, m, half]) => {
    const named = Number(h);
    if (Number(m ?? 0) !== minute) return false;
    if (half) return (named % 12) + (half.toLowerCase() === "p" ? 12 : 0) === hour;
    return named === hour || (named >= 1 && named <= 11 && named + 12 === hour);
  });
}

function dayLabel(date: string): string {
  const weekday = new Date(date).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  return `${weekday} ${date.slice(5)}`;
}
