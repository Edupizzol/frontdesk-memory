# Front Desk Memory

A front desk agent for small businesses that remembers each customer, corrects what changed, and forgets when asked.

Built for [Future AGI Hacks](https://spaces.geekroom.co.in/hackathons/future-agi-hacks), Track 2: Best agent that remembers. Work on this project started on 1 January 2027; nothing was built before the event.

## Status

Works and is tested: the customer memory, the business profiles, the calendar, the owner approvals, the chat agent with scripted model replies, and the web page that connects them.

Not done yet: a sign-in for the Owner view, Future AGI tracing and a public deploy. **The live Gemini model has been tried only in a few hand-run conversations with fictional customers.**

## Run it

Needs Node.js 22.18 or later.

```bash
npm ci
npm start
```

Open http://127.0.0.1:3000. Choose a business, tell it something, change it, start a new chat, then ask it to forget.

**Without an API key** the page uses a scripted sample, labelled as such. It writes to the real memory but understands only a few phrases: it does not know the services or rules of a business and cannot book. The Owner view then shows sample requests, also labelled.

**With a Gemini API key** the page uses the AI agent. Copy `.env.example` to `.env` and put the key in `GEMINI_API_KEY`. Each message, recent chat, and the customer's stored facts, upcoming appointments and latest requests to the owner are then sent to Google.

`npm test` and `npm run demo` need no key and call no model.

## Businesses

Each `.json` file in `profiles/` is one business, with its services, hours and rules. All are loaded on startup, and an invalid one stops it with an error that names the file and the field.

Each business has its own agent, memory file (`.data/memory-<id>.json`), calendar file (`.data/calendar-<id>.json`) and approvals file (`.data/approvals-<id>.json`). What a customer tells one business cannot be seen, recalled or erased through another, so "Erase everything" applies only to the chosen business.

## How memory works

Facts live in [Omega Memory](https://github.com/future-agi/omega), in one encrypted file per business. The key sits next to it, as `<file>.key`, so protect both.

- **Remember:** each fact has a field, a value and the chat it came from.
- **Correct:** a new value replaces the old one, so the agent never sees two addresses for one person.
- **Forget:** erases the fact and its older values, then checks that nothing is left. Erasing only the latest record would leave the old address on disk.
- **Limits:** only a fixed list of fields can be stored. Clinical details have no field and are refused.

Facts are read by field, so recall uses no AI tokens.

## Memory benchmark

`npm run benchmark` sends the same fictional conversations to three systems with the same model: no memory, default Omega memory, and this agent. It checks by code whether each one uses the current fact, avoids the old one, never brings back an erased one, and admits what it does not know. It prints a table with the sample size, the tokens, and every failed answer, ours included. The [method and its limits](benchmark/README.md) are described next to the code.

<!-- benchmark results: replace everything down to the end mark with the output of "npm run benchmark -- --report" -->
No results yet: the daily limit of the Gemini free tier stopped the first run.
<!-- end of benchmark results -->

## Calendar

The agent finds free times, books, moves and cancels. Code, not the model, checks opening hours, service length and conflicts, so two customers cannot take the same time.

- A customer can see and change only their own appointments.
- A time outside opening hours is booked only if the profile allows asking the owner and the owner approves it.
- "Erase everything" also erases past appointments. Upcoming ones stay until the customer cancels them.
- Each business takes one appointment at a time.

The calendar file is not encrypted. It holds a customer id, the service and the times, and no facts about the person.

## Owner approval

A profile lists in `ownerApproval` what the owner may grant: `discount`, `out_of_hours`, both or none. What is not listed is refused.

- **Ask:** the agent leaves a request in the approvals file, which survives a restart, and tells the customer it is pending. Nothing else changes. The customer can ask later how it stands, or withdraw it.
- **Decide:** the owner approves or declines in the Owner view. The model has no tool that decides, so nothing written in the chat can approve a request.
- **Approve a time:** code checks again that it is free and still to come, then books it. If not, nothing is booked and the owner reads why.
- **Approve a discount:** only the decision is recorded. The owner settles the amount with the customer.
- **Once:** a second decision on the same request changes nothing.

Customers are not notified. They hear the decision when they ask the front desk.

"Erase everything" also erases the customer's requests, pending ones included, so the owner can no longer approve them. A time already approved is an appointment and stays. Erasing a single fact keeps the requests but removes their free text, which might quote it. The name the owner sees is read from the customer memory each time and never copied into a request.

The approvals file is not encrypted. It holds a customer id, what was asked, and a few words about a discount.

**The Owner view has no sign-in.** Anyone who can open the page can read every request, with the customer's name, and approve or decline it. Put it behind a sign-in before serving the page to the public.

## Known limits

- The Gemini free tier allows 15 requests a minute, about 7 customer messages for everyone together. Above that the agent waits for about a minute and then asks the customer to try again.
- The field list cannot stop someone from typing a sensitive detail into an allowed field.
- Run one server process. Two sharing the same files could lose a change or book the same time twice.
- All customers in the demo and tests are fictional.
