import { createShape } from "/shape.js";

const $ = (id) => document.getElementById(id);
const shape = createShape($("shape"));

const FIELD_LABELS = {
  name: "Name",
  phone: "Phone",
  address: "Address",
  preferred_time: "Preferred time",
  preferred_staff: "Preferred staff",
  reminder_channel: "Reminders by",
  books_for: "Books for",
};

let facts = [];
let chat = 0;
let busy = false;
let agentName = "Front desk";
let businesses = [];
let business;
/** Goes up each time a business is chosen, so work begun before that can be told apart. */
let visit = 0;
/** What the visitor has tried so far, used only to suggest the next step. */
const tried = { changed: false, asked: false, forgot: false };

/** All text goes through textContent, so nothing a customer or agent writes can become markup. */
function element(tag, { text, ...properties } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body && JSON.stringify(body),
      // Longer than the server may wait for the model, so the page never gives up on a reply that is coming.
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new Error("The front desk is not reachable. Check your connection and try again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "Something went wrong. Try again.");
  return data;
}

/**
 * A request about the selected business. If the visitor chooses a business before the answer arrives, the
 * promise never settles, so the waiting code stops there and no late reply or error shows up in the wrong place.
 */
function ask(path, body) {
  const asked = visit;
  const request = body
    ? api(path, { ...body, business: business.id })
    : api(`${path}?business=${encodeURIComponent(business.id)}`);
  return new Promise((resolve, reject) => {
    request.then(
      (data) => { if (asked === visit) resolve(data); },
      (error) => { if (asked === visit) reject(error); },
    );
  });
}

/** One action at a time. aria-disabled keeps keyboard focus, which the disabled attribute would drop. */
async function exclusively(task) {
  if (busy) return;
  const begun = visit;
  setBusy(true);
  try {
    await task();
  } finally {
    if (begun === visit) setBusy(false);
  }
}

function setBusy(value) {
  busy = value;
  for (const button of document.querySelectorAll("[data-action]")) button.setAttribute("aria-disabled", String(value));
}

// Chat

/** The headline makes room for the conversation once it begins, and returns with each new chat. */
function setTalking(talking) {
  const view = $("customer-view");
  if (view.classList.contains("talking") === talking) return;
  const apply = () => {
    view.classList.toggle("talking", talking);
    $("log").scrollTop = $("log").scrollHeight;
  };
  if (document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    // The browser may skip the animation, for example in a hidden tab. The change itself still happens.
    document.startViewTransition(apply).ready.catch(() => {});
  } else apply();
}

function addEntry(kind, author, text, ...extra) {
  const entry = element("div", { className: `entry ${kind}` }, element("b", { text: author }), element("p", { text }), ...extra);
  $("log").append(entry);
  $("log").scrollTop = $("log").scrollHeight;
  return entry;
}

async function openChat() {
  ({ chat } = await ask("/api/chats", {}));
  $("log").replaceChildren();
  setTalking(false);
  $("chat-title").textContent = `Chat ${chat}`;
  addEntry("desk", agentName, `Welcome to ${business.name}. How can the front desk help?`);
  showFacts(facts);
}

const newChat = () => exclusively(async () => {
  try {
    await openChat();
    $("message").focus();
  } catch (error) {
    addEntry("failed", "Not started", error.message);
  }
});

const send = (text) => exclusively(async () => {
  setTalking(true);
  shape.think(true);
  const mine = addEntry("you", "You", text);
  const waiting = addEntry("desk", agentName, "Writing a reply…");
  // The server may wait for the model's limit per minute to pass.
  setTimeout(() => {
    waiting.querySelector("p").textContent = "Still writing. This can take about a minute when many people are asking.";
  }, 8000);
  try {
    if (!chat) ({ chat } = await ask("/api/chats", {}));
    const { reply, facts: latest } = await ask("/api/messages", { chat, message: text });
    waiting.remove();
    addEntry("desk", agentName, reply);
    if (/remember|know/i.test(text)) tried.asked = true;
    showFacts(latest, facts);
  } catch (error) {
    waiting.remove();
    const retry = element("button", { type: "button", text: "Try again" });
    const failed = addEntry("failed", "Not answered", error.message, retry);
    retry.addEventListener("click", () => {
      if (busy) return;
      mine.remove();
      failed.remove();
      $("message").focus();
      send(text);
    });
  } finally {
    shape.think(false);
  }
});

/** Walks a first-time visitor through telling, changing, returning and forgetting. */
function suggestNext() {
  const address = facts.find((fact) => fact.field === "address");
  let label = "Try saying";
  let text = "I live at 12 Palm Street";
  if (tried.forgot && !address) {
    label = "You have tried it all. Or tell it something else:";
    text = "I prefer weekday mornings";
  } else if (address && address.chat === chat) {
    if (tried.changed) {
      label = "Now come back later";
      text = "Start new chat";
    } else {
      label = "Now change it";
      text = address.value === "80 Lake Avenue" ? "I moved to 12 Palm Street" : "I moved to 80 Lake Avenue";
    }
  } else if (address) {
    label = tried.asked ? "Now ask it to forget" : "New chat, same memory. Ask";
    text = tried.asked ? "Forget my address" : "What do you remember about me?";
  }
  $("next-label").textContent = label;
  $("next-button").textContent = text;
  $("next").hidden = false;
}

// Memory card

/** The shape shows the facts of the customer view. Quietly means that nothing was forgotten, only put away. */
function drawFacts(quietly = false) {
  if (!$("customer-view").hidden) shape.show(facts.map((fact) => [fact.field, fact.learnedAt]), { quietly });
}

/** The time for today's facts, the day for older ones. */
function when(learnedAt) {
  const date = new Date(learnedAt);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("en", { timeStyle: "short" })
    : date.toLocaleDateString("en", { dateStyle: "medium" });
}

function showFacts(latest, before) {
  facts = latest;
  drawFacts();
  const rows = facts.map((fact) => {
    const old = before?.find((item) => item.field === fact.field);
    const fresh = before && old?.learnedAt !== fact.learnedAt;
    if (fresh && old) tried.changed = true;
    const label = FIELD_LABELS[fact.field] ?? fact.field;
    const erase = element("button", { type: "button", className: "erase", text: "Erase" });
    erase.dataset.action = "";
    erase.setAttribute("aria-label", `Erase ${label.toLowerCase()}`);
    erase.addEventListener("click", () => eraseFact(fact.field, label));
    const details = element("div", {},
      element("p", { className: "label", text: label }),
      ...(fresh && old ? [element("del", { text: old.value })] : []),
      element("p", { className: "value", text: fact.value }),
      element("p", { className: "source", text: `${fact.chat === chat ? "This chat" : fact.chat ? `Chat ${fact.chat}` : "An earlier chat"}, ${when(fact.learnedAt)}` }));
    const row = element("li", { className: fresh ? "fact fresh" : "fact" }, details, erase);
    row.dataset.field = fact.field;
    return row;
  });
  if (before?.some((old) => !facts.some((fact) => fact.field === old.field))) tried.forgot = true;
  $("facts").replaceChildren(...rows);
  $("count").textContent = facts.length;
  $("memory-empty").textContent = "Nothing yet. Tell the front desk something, and it will appear here.";
  $("memory-empty").hidden = facts.length > 0;
  $("erase-all").hidden = facts.length === 0;
  $("memory-status").textContent = "";
  if (busy) setBusy(true);
  suggestNext();
}

async function forget(field, label) {
  const result = await ask("/api/forget", { field });
  showFacts(result.facts, facts);
  // The button that was pressed is gone, so focus moves to the section title.
  $("memory-title").focus();
  $("memory-status").textContent = result.verified
    ? `${label} erased, older values included. Checked: nothing was left behind.`
    : `${label} erased, but the check could not confirm that nothing was left behind.`;
}

const showEraseError = (error) => { $("memory-status").textContent = `Not erased. ${error.message}`; };

const eraseFact = (field, label) => exclusively(() => forget(field, label).catch(showEraseError));

const eraseEverything = () => exclusively(async () => {
  try {
    await forget("everything", `Everything about you at ${business.name}`);
  } catch (error) {
    return showEraseError(error);
  }
  const outcome = `${$("memory-status").textContent} Your requests to the owner were erased too. Upcoming appointments stay until you cancel them.`;
  // The old conversation still shows the erased facts, so it is closed too.
  try {
    await openChat();
  } catch {
    chat = 0;
    $("log").replaceChildren();
  }
  $("memory-status").textContent = outcome;
});

// Owner view

async function loadApprovals() {
  // The list of businesses is still on its way, and opening one comes back here.
  if (!business) return;
  $("approvals-retry").hidden = true;
  $("owner-status").textContent = "Loading requests…";
  try {
    const { sample, items } = await ask("/api/approvals");
    $("approvals-sample").hidden = !sample;
    $("approvals-note").hidden = sample;
    $("owner-status").textContent = items.some((item) => item.status === "pending") ? "" : "Nothing is waiting for you.";
    $("approvals").replaceChildren(...items.map(approvalRow));
    // Here each region stands for a request still waiting.
    const spots = Object.keys(FIELD_LABELS);
    const waiting = items.slice(0, spots.length).flatMap((item, i) => (item.status === "pending" ? [[spots[i], item.id]] : []));
    if (!$("owner-view").hidden) shape.show(waiting, { quietly: true });
  } catch (error) {
    $("owner-status").textContent = error.message;
    $("approvals-retry").hidden = false;
  }
}

function approvalRow(item) {
  const row = element("li", {},
    element("p", { className: "request", text: item.request }),
    element("p", { text: `${item.customer}. ${item.reason}.` }),
    ...(item.details ? [element("p", { text: `As the front desk noted it: “${item.details}”` })] : []));
  if (item.status !== "pending") {
    row.append(element("p", { text: DECISIONS[item.status] }));
    return row;
  }
  const button = (text, decision, className) => {
    const node = element("button", { type: "button", text, className });
    node.dataset.action = "";
    node.setAttribute("aria-label", `${text}: ${item.request}`);
    node.addEventListener("click", () => decide(item, decision));
    return node;
  };
  row.append(element("div", {}, button("Approve", "approved", "main"), button("Decline", "declined", "")));
  return row;
}

const DECISIONS = { approved: "Approved", declined: "Declined", expired: "The time passed without a decision" };

const decide = (item, decision) => exclusively(async () => {
  try {
    await ask("/api/approvals", { id: item.id, decision });
    await loadApprovals();
    $("owner-title").focus();
    $("owner-status").textContent = `${DECISIONS[decision]}: ${item.request}.`;
  } catch (error) {
    // The request may have been withdrawn or decided elsewhere, so the list is read again.
    await loadApprovals();
    $("owner-title").focus();
    $("owner-status").textContent = error.message;
  }
});

function showView() {
  const owner = location.hash === "#owner";
  const changed = $("owner-view").hidden === owner;
  $("customer-view").hidden = owner;
  $("owner-view").hidden = !owner;
  for (const link of document.querySelectorAll("nav a")) {
    if ((link.hash === "#owner") === owner) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (changed) shape.scatter();
  if (owner) loadApprovals();
  else drawFacts(true);
}

// Start

async function start() {
  $("load-error").hidden = true;
  // No other business can be chosen while the list itself is loading.
  $("profile").disabled = true;
  try {
    const { agentIsSample, items } = await api("/api/businesses");
    businesses = items;
    agentName = agentIsSample ? "Scripted sample" : "Front desk";
    $("agent-sample").hidden = !agentIsSample;
    $("profile").replaceChildren(...businesses.map(({ id, name }) => element("option", { value: id, text: name })));
  } catch (error) {
    return showLoadError(error);
  }
  const wanted = business?.id ?? savedBusiness();
  business = businesses.find(({ id }) => id === wanted) ?? businesses[0];
  $("profile").value = business.id;
  $("profile").disabled = false;
  await openBusiness();
}

/** Clears what belongs to the previous business before asking for the new one's card. */
async function openBusiness() {
  Object.assign(tried, { changed: false, asked: false, forgot: false });
  $("load-error").hidden = true;
  $("business-name").textContent = $("confirm-business").textContent = business.name;
  chat = 0;
  $("chat-title").textContent = "Chat";
  $("log").replaceChildren();
  // Put away rather than forgotten, so the facts must not seem to dissolve.
  facts = [];
  drawFacts(true);
  showFacts(facts);
  $("next").hidden = true;
  $("approvals").replaceChildren();
  if (!$("owner-view").hidden) loadApprovals();
  $("memory-empty").textContent = "Looking for what we remember…";
  try {
    ({ facts } = await ask("/api/state"));
    await openChat();
  } catch (error) {
    showLoadError(error);
  }
}

function showLoadError(error) {
  $("memory-empty").textContent = "What we remember could not be loaded.";
  $("load-error").firstElementChild.textContent = error.message;
  $("load-error").hidden = false;
}

// Storage can be blocked by the browser. The choice is then just not kept across a reload.
function savedBusiness() {
  try {
    return localStorage.getItem("business");
  } catch {
    return null;
  }
}

function saveBusiness() {
  try {
    localStorage.setItem("business", business.id);
  } catch {}
}

$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("message").value.trim();
  if (!text || busy) return;
  $("message").value = "";
  send(text);
});
$("next-button").addEventListener("click", () => {
  if ($("next-button").textContent === "Start new chat") newChat();
  else send($("next-button").textContent);
});
$("new-chat").addEventListener("click", newChat);
$("profile").addEventListener("change", () => {
  business = businesses.find(({ id }) => id === $("profile").value);
  saveBusiness();
  visit++;
  shape.think(false);
  shape.scatter();
  // An action still waiting belongs to the previous business and must not hold up this one.
  busy = false;
  exclusively(openBusiness);
});
$("erase-all").addEventListener("click", () => { if (!busy) $("confirm").showModal(); });
$("confirm-no").addEventListener("click", () => $("confirm").close());
$("confirm-yes").addEventListener("click", () => {
  $("confirm").close();
  eraseEverything();
});
$("approvals-retry").addEventListener("click", loadApprovals);
$("reload").addEventListener("click", () => exclusively(start));
window.addEventListener("hashchange", () => {
  showView();
  if (location.hash === "#owner") $("owner-title").focus();
});
showView();
exclusively(start);
