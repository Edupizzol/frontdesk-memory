import { createHash, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FrontDeskAgent } from "./agent.ts";
import type { Approvals } from "./approvals.ts";
import { FACT_FIELDS, type CustomerMemory, type FactField } from "./customer-memory.ts";
import { limitMessage } from "./rate-limit.ts";

/** Each business has its own memory, agent and requests to the owner, so a fact told to one cannot reach another. */
export interface Business {
  id: string;
  name: string;
  memory: CustomerMemory;
  agent: FrontDeskAgent;
  approvals: Approvals;
}

export interface FrontDeskParts {
  businesses: Business[];
  /** True for the scripted stand-in. The interface then says that no AI is answering. */
  agentIsSample: boolean;
  /** Turn on when the page is served over HTTPS. */
  secureCookie?: boolean;
  logError?: (error: unknown) => void;
}

const MAX_BODY_BYTES = 8 * 1024;
const MAX_MESSAGE_LENGTH = 1000;
const MAX_TRACKED_VISITS = 10_000;
const COOKIE = "frontdesk_visitor";
const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/** An error whose message is safe to show to the visitor. Anything else becomes a generic 500. */
class PublicError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createFrontDeskServer(parts: FrontDeskParts): Server {
  const { businesses } = parts;
  const logError = parts.logError ?? console.error;
  // Requests are matched against this list and never turned into a path, so they cannot leave public/.
  const publicFiles = new Set(readdirSync(PUBLIC_DIR).filter((name) => CONTENT_TYPES[extname(name)]));
  /** Chats are counted separately for each customer of each business. */
  const latestChats = new Map<string, { chat: number; used: boolean }>();
  const visitKey = (business: Business, customerId: string) => `${business.id}/${customerId}`;

  function findBusiness(id: unknown): Business {
    const business = businesses.find((item) => item.id === id);
    if (!business) throw new PublicError(400, "Unknown business. Reload the page and choose one from the list.");
    return business;
  }

  const factsOf = async (business: Business, customerId: string) =>
    (await business.memory.recall(customerId)).map(({ field, value, chatId, learnedAt }) => ({ field, value, chat: chatNumber(chatId), learnedAt }));

  async function startChat(business: Business, customerId: string): Promise<number> {
    const facts = await factsOf(business, customerId);
    const key = visitKey(business, customerId);
    // After a restart the count continues from the chats that stored facts refer to.
    const latest = latestChats.get(key) ?? { chat: Math.max(0, ...facts.map((fact) => fact.chat ?? 0)), used: true };
    const next = latest.used ? { chat: latest.chat + 1, used: false } : latest;
    trackChat(key, next);
    return next.chat;
  }

  function trackChat(key: string, state: { chat: number; used: boolean }): void {
    latestChats.delete(key);
    latestChats.set(key, state);
    if (latestChats.size > MAX_TRACKED_VISITS) latestChats.delete(latestChats.keys().next().value!);
  }

  async function read(path: string, query: URLSearchParams, req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    if (path === "/api/businesses") {
      return { agentIsSample: parts.agentIsSample, items: businesses.map(({ id, name }) => ({ id, name })) };
    }
    if (path === "/api/state") {
      const business = findBusiness(query.get("business"));
      let token = visitorToken(req);
      if (!token) {
        token = randomBytes(32).toString("base64url");
        const secure = parts.secureCookie ? "; Secure" : "";
        res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`);
      }
      return { facts: await factsOf(business, customerIdOf(token)) };
    }
    if (path === "/api/approvals") {
      const { approvals } = findBusiness(query.get("business"));
      return { sample: approvals.sample, items: await approvals.list() };
    }
    throw new PublicError(404, "Not found.");
  }

  async function write(path: string, req: IncomingMessage): Promise<unknown> {
    requireSameOrigin(req);
    const token = visitorToken(req);
    if (!token) throw new PublicError(401, "Your visit was not recognised. Allow cookies for this page and reload it.");
    const customerId = customerIdOf(token);
    const body = await readJson(req);

    if (path === "/api/chats") return { chat: await startChat(findBusiness(body.business), customerId) };
    if (path === "/api/messages") {
      const business = findBusiness(body.business);
      const { chat, message } = body;
      if (!Number.isSafeInteger(chat) || (chat as number) < 1) throw new PublicError(400, "Start a new chat and try again.");
      if (typeof message !== "string" || !message.trim()) throw new PublicError(400, "Write a message first.");
      if (message.length > MAX_MESSAGE_LENGTH) throw new PublicError(400, `Keep messages under ${MAX_MESSAGE_LENGTH} characters.`);
      const key = visitKey(business, customerId);
      const latest = latestChats.get(key)?.chat ?? 0;
      trackChat(key, { chat: Math.max(latest, chat as number), used: true });
      return { reply: await askAgent(business, customerId, chat as number, message.trim()), facts: await factsOf(business, customerId) };
    }
    if (path === "/api/forget") {
      const business = findBusiness(body.business);
      const field = body.field;
      if (field !== "everything" && !(FACT_FIELDS as readonly unknown[]).includes(field)) throw new PublicError(400, "Unknown fact.");
      // Through the agent, not the memory, so the value also leaves the chat history.
      const result = await business.agent.forget(customerId, field as FactField | "everything");
      return { ...result, facts: await factsOf(business, customerId) };
    }
    if (path === "/api/approvals") {
      // The owner view has no sign-in, so anyone who can open the page can decide. The chat cannot reach this.
      const { approvals } = findBusiness(body.business);
      const { id, decision } = body;
      if (typeof id !== "string" || (decision !== "approved" && decision !== "declined")) throw new PublicError(400, "Unknown decision.");
      const result = await approvals.decide(id, decision);
      if ("refused" in result) throw new PublicError(409, result.refused);
      return result;
    }
    throw new PublicError(404, "Not found.");
  }

  async function askAgent({ agent }: Business, customerId: string, chat: number, message: string): Promise<string> {
    try {
      // The chat id includes the customer, so an agent that keeps history by chat id cannot mix two visitors.
      return (await agent.reply({ customerId, chatId: `${customerId}.chat-${chat}`, message })).text;
    } catch (error) {
      logError(error);
      const busy = limitMessage(error);
      if (busy) throw new PublicError(503, busy);
      throw new PublicError(502, "The front desk could not answer. Your message was not lost: try again.");
    }
  }

  async function sendFile(path: string, res: ServerResponse): Promise<void> {
    const name = path === "/" ? "index.html" : path.slice(1);
    if (!publicFiles.has(name)) throw new PublicError(404, "Not found.");
    const content = await readFile(join(PUBLIC_DIR, name));
    res.writeHead(200, { "Content-Type": CONTENT_TYPES[extname(name)], "Cache-Control": "no-cache" }).end(content);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    const [path = "/", query] = (req.url ?? "/").split("?");
    const reading = req.method === "GET" || req.method === "HEAD";
    if (!reading && req.method !== "POST") throw new PublicError(405, "Method not allowed.");
    if (path.startsWith("/api/")) sendJson(res, 200, reading ? await read(path, new URLSearchParams(query), req, res) : await write(path, req));
    else if (reading) await sendFile(path, res);
    else throw new PublicError(405, "Method not allowed.");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const known = error instanceof PublicError;
      if (!known) logError(error);
      if (res.headersSent) return void res.destroy();
      // A refused body may still be arriving, so the connection is not reused.
      if (req.method === "POST") res.setHeader("Connection", "close");
      sendJson(res, known ? error.status : 500, { error: known ? error.message : "Something went wrong. Try again." });
    });
  });
  server.requestTimeout = 15_000;
  return server;
}

/** The cookie value is a secret, so only its hash is used as the customer id that reaches storage, logs and traces. */
function customerIdOf(token: string): string {
  return `visitor-${createHash("sha256").update(token).digest("hex")}`;
}

function visitorToken(req: IncomingMessage): string | undefined {
  return new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie ?? "")?.[1];
}

function chatNumber(chatId: string): number | null {
  const number = /\.chat-(\d+)$/.exec(chatId)?.[1];
  return number ? Number(number) : null;
}

function requireSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin ?? "";
  if (!URL.canParse(origin) || new URL(origin).host !== req.headers.host) throw new PublicError(403, "This request came from another site.");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new PublicError(415, "Send JSON.");
  const text = await readBody(req);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new PublicError(400, "The request is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new PublicError(400, "The request is not valid JSON.");
  return body as Record<string, unknown>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        reject(new PublicError(413, "The message is too long."));
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new PublicError(400, "The request was interrupted.")));
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }).end(JSON.stringify(body));
}
