# Front Desk Memory

A front desk agent for small businesses that remembers each customer, corrects what changed, and forgets when asked.

Built for [Future AGI Hacks](https://spaces.geekroom.co.in/hackathons/future-agi-hacks), Track 2: Best agent that remembers. Work on this project started on 1 January 2027; nothing was built before the event.

## Status

Works and is tested: the customer memory, the business profiles, the calendar, the chat agent with scripted model replies, and the web page that connects them.

Not done yet: real owner approvals (the Owner view shows labelled sample requests), Future AGI tracing and a public deploy. **The agent has not been tested with the live Gemini model.**

## Run it

Needs Node.js 22.18 or later.

```bash
npm ci
npm start
```

Open http://127.0.0.1:3000. Choose a business, tell it something, change it, start a new chat, then ask it to forget.

**Without an API key** the page uses a scripted sample, labelled as such. It writes to the real memory but understands only a few phrases: it does not know the services or rules of a business and cannot book.

**With a Gemini API key** the page uses the AI agent. Copy `.env.example` to `.env` and put the key in `GEMINI_API_KEY`. Each message, recent chat, and the customer's stored facts and upcoming appointments are then sent to Google.

`npm test` and `npm run demo` need no key and call no model.

## Businesses

Each `.json` file in `profiles/` is one business, with its services, hours and rules. All are loaded on startup, and an invalid one stops it with an error that names the file and the field.

Each business has its own agent, memory file (`.data/memory-<id>.json`) and calendar file (`.data/calendar-<id>.json`). What a customer tells one business cannot be seen, recalled or erased through another, so "Erase everything" applies only to the chosen business.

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
- A time outside opening hours is never booked.
- "Erase everything" also erases past appointments. Upcoming ones stay until the customer cancels them.
- Each business takes one appointment at a time.

The calendar file is not encrypted. It holds a customer id, the service and the times, and no facts about the person.

## Known limits

- The Gemini free tier allows 15 requests a minute, about 7 customer messages for everyone together. Above that the agent waits for about a minute and then asks the customer to try again.
- The field list cannot stop someone from typing a sensitive detail into an allowed field.
- Run one server process. Two sharing the same files could lose a change or book the same time twice.
- All customers in the demo and tests are fictional.
