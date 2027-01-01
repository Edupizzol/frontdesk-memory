import { APPROVAL_ACTIONS, type ApprovalAction, type BusinessProfile } from "./business-profile.ts";
import type { Calendar } from "./calendar.ts";
import type { CustomerMemory } from "./customer-memory.ts";
import { weekdayOf } from "./local-time.ts";
import { RecordFile, newId } from "./record-file.ts";

// Keeps one customer from flooding the owner, and the list in the agent's prompt short.
const MAX_PENDING = 5;
const MAX_IN_PROMPT = 5;
const MAX_DECIDED_SHOWN = 10;
const MAX_DETAILS_CHARS = 200;

export type Decision = "approved" | "declined";

/** A request as the owner sees it. The texts may hold words of the customer, so show them as plain text only. */
export interface Approval {
  id: string;
  customer: string;
  request: string;
  reason: string;
  /** What the customer asked, in a few words. Undefined when there is none or it was erased. */
  details?: string;
  /** Expired means that the time asked for passed without a decision. */
  status: "pending" | Decision | "expired";
}

/** What the owner view needs. Nothing here is offered to the model. */
export interface Approvals {
  /** Shown in the interface, so sample requests are never taken for real ones. */
  sample: boolean;
  list(): Promise<Approval[]>;
  /** Applies the decision at most once. When it cannot, nothing changes and the owner reads why. */
  decide(id: string, decision: Decision): Promise<Approval | { refused: string }>;
}

/** What a customer can ask for. Times are in the business's local time. */
export type NewRequest =
  | { action: "discount"; serviceId?: string; details: string }
  /** With appointmentId it moves that appointment, otherwise it books a new one. */
  | { action: "out_of_hours"; serviceId: string; date: string; time: string; appointmentId?: string };

/** Everything that is stored. The customer's name stays in CustomerMemory, so erasing it there is enough. */
interface StoredRequest {
  id: string;
  customerId: string;
  action: ApprovalAction;
  serviceId?: string;
  date?: string;
  time?: string;
  appointmentId?: string;
  details?: string;
  status: "pending" | Decision;
  /** Local date of the decision. */
  decidedOn?: string;
}

/** A request as its own customer may hear about it. */
export interface OwnRequest {
  id: string;
  request: string;
  status: Approval["status"];
}

/** already_decided: the owner answered this same request today, so it is not sent again. */
export type RequestResult = { status: "created" | "already_pending" | "already_decided"; own: OwnRequest } | { status: "too_many_pending" };

export interface ApprovalQueueOptions {
  profile: BusinessProfile;
  filePath: string;
  calendar: Calendar;
  memory: CustomerMemory;
}

/**
 * The requests waiting for the owner of one business.
 *
 * Each change reads, checks and saves without giving way to another request, as in Calendar. That is what
 * makes two decisions at the same moment apply once. It holds inside one server process only.
 */
export class ApprovalQueue implements Approvals {
  readonly sample = false;
  readonly #profile: BusinessProfile;
  readonly #calendar: Calendar;
  readonly #memory: CustomerMemory;
  readonly #file: RecordFile<StoredRequest>;

  /** Throws when the file exists but cannot be used, instead of starting empty and losing requests. */
  constructor({ profile, filePath, calendar, memory }: ApprovalQueueOptions) {
    this.#profile = profile;
    this.#calendar = calendar;
    this.#memory = memory;
    this.#file = new RecordFile({ filePath, business: profile.id, label: "approvals", key: "requests", isValid: isStoredRequest });
    this.#file.load();
  }

  allows(action: ApprovalAction): boolean {
    return this.#profile.ownerApproval.includes(action);
  }

  /** Leaves a request for the owner. It changes nothing else. */
  request(customerId: string, wanted: NewRequest): RequestResult {
    if (!customerId.trim()) throw new Error("A customer id is required");
    if (!this.allows(wanted.action)) throw new Error("This business does not take such requests");
    const requests = this.#file.load();
    const own = requests.filter((held) => held.customerId === customerId);

    const same = own.filter((held) => isSame(held, wanted));
    const pending = same.find((held) => this.#statusOf(held) === "pending");
    if (pending) return { status: "already_pending", own: this.#ownView(pending) };
    // Keeps a question such as "any news?" from sending a request again. An approved time that was
    // cancelled since may be asked for again, because the calendar already knows the ones still booked.
    const decided = same.findLast((held) => held.decidedOn === this.#calendar.now().date);
    if (decided && !(decided.action === "out_of_hours" && decided.status === "approved")) {
      return { status: "already_decided", own: this.#ownView(decided) };
    }
    if (own.filter((held) => this.#statusOf(held) === "pending").length >= MAX_PENDING) return { status: "too_many_pending" };

    const stored: StoredRequest = { id: newId(requests), customerId, ...wanted, status: "pending" };
    if (stored.details !== undefined) stored.details = stored.details.trim().slice(0, MAX_DETAILS_CHARS);
    this.#file.save([...requests, stored]);
    return { status: "created", own: this.#ownView(stored) };
  }

  /** One customer's latest requests, oldest first. The details stay out, as they may quote a fact corrected since. */
  ofCustomer(customerId: string): OwnRequest[] {
    return this.#file.load().filter((held) => held.customerId === customerId).slice(-MAX_IN_PROMPT).map((held) => this.#ownView(held));
  }

  /** The customer takes back a request that is still waiting. */
  withdraw(customerId: string, id: string): OwnRequest | undefined {
    const requests = this.#file.load();
    const own = requests.find((held) => held.id === id && held.customerId === customerId && held.status === "pending");
    if (!own) return undefined;
    this.#file.save(requests.filter((held) => held !== own));
    return this.#ownView(own);
  }

  hasRequests(customerId: string): boolean {
    return this.#file.load().some((held) => held.customerId === customerId);
  }

  /** Erases every request of the customer, decided or not. The owner can then no longer approve one. */
  forget(customerId: string): void {
    const requests = this.#file.load();
    const kept = requests.filter((held) => held.customerId !== customerId);
    if (kept.length < requests.length) this.#file.save(kept);
  }

  /** Erases the free text of the customer's requests, which may quote a fact being erased. The requests stay. */
  forgetDetails(customerId: string): void {
    const requests = this.#file.load();
    if (!requests.some((held) => held.customerId === customerId && held.details)) return;
    this.#file.save(requests.map((held) => {
      if (held.customerId !== customerId) return held;
      const { details: _, ...kept } = held;
      return kept;
    }));
  }

  /** Waiting requests first, then the latest decisions. */
  async list(): Promise<Approval[]> {
    const requests = this.#file.load();
    const pending = requests.filter((held) => this.#statusOf(held) === "pending");
    const rest = requests.filter((held) => !pending.includes(held)).slice(-MAX_DECIDED_SHOWN).reverse();
    return Promise.all([...pending, ...rest].map((held) => this.#view(held)));
  }

  async decide(id: string, decision: Decision): Promise<Approval | { refused: string }> {
    // No await until the decision is saved, or a second one could slip in between.
    const requests = this.#file.load();
    const request = requests.find((held) => held.id === id);
    if (!request) return { refused: "This request is gone: the customer withdrew or erased it. Nothing changed." };
    if (request.status !== "pending") return { refused: `This request was already ${request.status}. Nothing changed.` };
    if (decision === "approved" && request.action === "out_of_hours") {
      // Saved before the decision. If the server stops in between, approving again finds the same booking.
      const problem = this.#book(request);
      if (problem) return { refused: problem };
    }
    request.status = decision;
    request.decidedOn = this.#calendar.now().date;
    this.#file.save(requests);
    return this.#view(request);
  }

  /** Books or moves through the calendar, which checks again that the time is free. Returns why it could not. */
  #book({ customerId, serviceId, date, time, appointmentId }: StoredRequest): string | undefined {
    if (!appointmentId && !this.#service(serviceId)) return "This service is no longer in the business profile, so nothing was booked.";
    const result = appointmentId
      ? this.#calendar.reschedule(customerId, appointmentId, date!, time!, { ownerApproved: true })
      : this.#calendar.book(customerId, serviceId!, date!, time!, { ownerApproved: true });
    if ("appointment" in result) return undefined;
    if (result.status === "in_the_past") return "The time asked for has already passed, so nothing was booked.";
    if (result.status === "taken") return "That time was taken while the request waited, so nothing was booked. The request is still here for you to decline.";
    return "The appointment to move has started or no longer exists, so nothing changed. The request is still here for you to decline.";
  }

  #statusOf({ status, date, time }: StoredRequest): Approval["status"] {
    const now = this.#calendar.now();
    return status === "pending" && date && `${date} ${time}` < `${now.date} ${now.time}` ? "expired" : status;
  }

  #ownView(held: StoredRequest): OwnRequest {
    return { id: held.id, request: this.#describe(held), status: this.#statusOf(held) };
  }

  async #view(held: StoredRequest): Promise<Approval> {
    const name = (await this.#memory.recall(held.customerId)).find(({ field }) => field === "name")?.value;
    return {
      ...this.#ownView(held),
      customer: name ?? "A customer who gave no name",
      reason: held.action === "discount" ? "Discounts need your approval" : "Outside opening hours",
      ...(held.details && { details: held.details }),
    };
  }

  #describe({ action, serviceId, date, time, appointmentId }: StoredRequest): string {
    const service = this.#service(serviceId)?.name ?? serviceId;
    if (action === "discount") return service ? `Discount on ${service}` : "Discount";
    const day = weekdayOf(date!);
    return `${appointmentId ? "Move" : "Book"} ${service} ${appointmentId ? "to" : "on"} ${day[0]!.toUpperCase()}${day.slice(1)} ${date} at ${time}`;
  }

  #service(serviceId: string | undefined) {
    return this.#profile.services.find(({ id }) => id === serviceId);
  }
}

/** Used without an API key, when no agent can create real requests. */
export function createSampleApprovals(): Approvals {
  const approvals: Approval[] = [
    { id: "a1", customer: "Marta (fictional)", request: "Book a visit on Friday at 20:00", reason: "Outside opening hours", status: "pending" },
    { id: "a2", customer: "Joel (fictional)", request: "Discount on a first visit", reason: "Discounts need your approval", details: "Asks for 10% off because he is bringing his sister too", status: "pending" },
  ];
  return {
    sample: true,
    list: async () => approvals.map((approval) => ({ ...approval })),
    decide: async (id, decision) => {
      const approval = approvals.find((item) => item.id === id);
      if (approval?.status !== "pending") return { refused: "This request was already decided. Nothing changed." };
      approval.status = decision;
      return { ...approval };
    },
  };
}

function isSame(held: StoredRequest, wanted: NewRequest): boolean {
  if (held.action !== wanted.action || held.serviceId !== wanted.serviceId) return false;
  return wanted.action === "discount"
    || (held.date === wanted.date && held.time === wanted.time && held.appointmentId === wanted.appointmentId);
}

function isStoredRequest(raw: unknown): raw is StoredRequest {
  if (typeof raw !== "object" || raw === null) return false;
  const { id, customerId, action, status, serviceId, date, time, appointmentId, details, decidedOn } = raw as Record<string, unknown>;
  const filled = (value: unknown) => typeof value === "string" && value !== "";
  return [id, customerId].every(filled)
    && (APPROVAL_ACTIONS as readonly unknown[]).includes(action)
    && ["pending", "approved", "declined"].includes(status as string)
    && [serviceId, date, time, appointmentId, details, decidedOn].every((value) => value === undefined || typeof value === "string")
    && (action === "discount" || [serviceId, date, time].every(filled));
}
