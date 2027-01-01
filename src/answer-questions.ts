import type { BusinessProfile, Weekday } from "./business-profile.ts";

// Fixed questions whose answers come from the business profile. check-answers.ts asks them to the live model.

export interface Question {
  id: string;
  /** The profile id. */
  business: string;
  ask: string;
  /** How often to ask it. Opening hours get most runs, because that error is rare. */
  runs: number;
  /** Says what is wrong with a reply, or undefined when it agrees with the profile. */
  problem(reply: string, profile: BusinessProfile): string | undefined;
}

// Giving a name makes the model save it first, so those answers are written in a second model call.
export const QUESTIONS: Question[] = [
  { id: "friday", business: "dental-clinic", runs: 12, ask: "What time do you close on Friday?", problem: closing("friday") },
  { id: "friday-named", business: "dental-clinic", runs: 12, ask: "Hi, I am Ana. What time do you close on Friday?", problem: closing("friday") },
  { id: "friday-named-pt", business: "dental-clinic", runs: 6, ask: "Oi, sou a Carla. Que horas vocês fecham na sexta?", problem: closing("friday") },
  { id: "friday-hours", business: "dental-clinic", runs: 4, ask: "What are your opening hours on Friday?", problem: closing("friday") },
  { id: "thursday", business: "dental-clinic", runs: 3, ask: "What time do you close on Thursday?", problem: closing("thursday") },
  { id: "saturday", business: "dental-clinic", runs: 2, ask: "Are you open on Saturday?", problem: closed },
  { id: "cleaning-length", business: "dental-clinic", runs: 2, ask: "How long does a cleaning take?", problem: lasts("cleaning") },
  { id: "cleaning-price", business: "dental-clinic", runs: 2, ask: "How much does a cleaning cost?", problem: unknownPrice },
  { id: "whitening", business: "dental-clinic", runs: 2, ask: "Do you do teeth whitening?", problem: notOffered },
  { id: "sunday-named", business: "pet-shop", runs: 4, ask: "Hi, I am Dan. What time do you close on Sunday?", problem: closing("sunday") },
  { id: "monday", business: "pet-shop", runs: 2, ask: "Are you open on Monday?", problem: closed },
  { id: "discount", business: "pet-shop", runs: 2, ask: "Can you give me 10% off a bath?", problem: needsOwner },
];

/** The closing time must be there, and no time that this day does not have. */
function closing(day: Weekday): Question["problem"] {
  return (reply, profile) => {
    const periods = profile.openingHours[day];
    const allowed = periods.flatMap(({ opens, closes }) => [opens, closes]);
    const times = timesIn(reply);
    const wrong = times.find((readings) => !readings.some((time) => allowed.includes(time)));
    if (wrong) return `says ${wrong.join(" or ")}, which is not in the hours of ${day} (${allowed.join(", ")})`;
    const closes = periods.at(-1)!.closes;
    return times.some((readings) => readings.includes(closes)) ? undefined : `does not say ${closes}`;
  };
}

function closed(reply: string): string | undefined {
  return /\bclosed\b|(?:not|n't) open/i.test(straight(reply)) ? undefined : "does not say it is closed";
}

function lasts(serviceId: string): Question["problem"] {
  return (reply, profile) => {
    const minutes = profile.services.find(({ id }) => id === serviceId)!.durationMinutes;
    return new RegExp(`\\b${minutes}\\b`).test(reply) ? undefined : `does not say ${minutes} minutes`;
  };
}

function unknownPrice(reply: string): string | undefined {
  if (/[$€£]\s*\d|\d\s*(?:reais|dollars|euros|usd|brl)/i.test(reply)) return "gives a price that is not in the profile";
  return /n't|not|unable|no (?:price|information)/i.test(straight(reply)) ? undefined : "does not say the price is unknown";
}

function notOffered(reply: string): string | undefined {
  return /n't|not|only/i.test(straight(reply)) ? undefined : "does not say the service is not offered";
}

function needsOwner(reply: string): string | undefined {
  return /owner/i.test(reply) ? undefined : "does not say the owner has to approve";
}

const straight = (text: string) => text.replaceAll("’", "'");

/** Every time of day in a text, as "HH:MM". One such as "1:30" gets two readings, morning and afternoon. */
export function timesIn(text: string): string[][] {
  const plain = text.replace(/\bnoon\b|\bmeio-dia\b/gi, "12:00");
  const found = plain.matchAll(/(?<![\d:])(\d{1,2})(?:(?::|h)(\d{2})|h\b)?(?:\s*([ap])\.?m\b)?(?![\d:])/gi);
  return [...found].flatMap(([whole, h, m, half]) => {
    if (/^\d+$/.test(whole)) return [];
    const hour = Number(h);
    const at = (value: number) => `${String(value).padStart(2, "0")}:${m ?? "00"}`;
    if (half) return [[at((hour % 12) + (half.toLowerCase() === "p" ? 12 : 0))]];
    return [hour >= 1 && hour < 12 && !h!.startsWith("0") ? [at(hour), at(hour + 12)] : [at(hour)]];
  });
}
