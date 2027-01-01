# Front Desk Memory

A front desk agent for small businesses that remembers each customer, corrects what changed, and forgets when asked.

Built for [Future AGI Hacks](https://spaces.geekroom.co.in/hackathons/future-agi-hacks), Track 2: Best agent that remembers. Work on this project started on 1 January 2027; nothing was built before the event.

## Status

Works and is tested: the customer memory, the business profiles, the chat agent with scripted model replies, and the web page that connects them.

Not done yet: real owner approvals (the Owner view shows labelled sample requests), the calendar, Future AGI tracing and a public deploy. **The agent has not been tested with the live Gemini model.**

## Run it

Needs Node.js 22.18 or later.

```bash
npm ci
npm start
```

Open http://127.0.0.1:3000. Choose a business, tell it something, change it, start a new chat, then ask it to forget.

**Without an API key** the page uses a scripted sample, labelled as such. It writes to the real memory but understands only a few phrases and does not know the services or rules of a business.

**With a Gemini API key** the page uses the AI agent. Copy `.env.example` to `.env` and put the key in `GEMINI_API_KEY`. Each message, recent chat and the customer's stored facts are then sent to Google.

`npm test` and `npm run demo` need no key and call no model.

## Businesses

Each `.json` file in `profiles/` is one business, with its services, hours and rules. All are loaded on startup, and an invalid one stops it with an error that names the file and the field.

Each business has its own agent and its own memory file, `.data/memory-<id>.json`. What a customer tells one business cannot be seen, recalled or erased through another, so "Erase everything" applies only to the chosen business.

## How memory works

Facts live in [Omega Memory](https://github.com/future-agi/omega), in one encrypted file per business. The key sits next to it, as `<file>.key`, so protect both.

- **Remember:** each fact has a field, a value and the chat it came from.
- **Correct:** a new value replaces the old one, so the agent never sees two addresses for one person.
- **Forget:** erases the fact and its older values, then checks that nothing is left. Erasing only the latest record would leave the old address on disk.
- **Limits:** only a fixed list of fields can be stored. Clinical details have no field and are refused.

Facts are read by field, so recall uses no AI tokens.

## Known limits

- The field list cannot stop someone from typing a sensitive detail into an allowed field.
- Writes are queued inside one process. Two servers sharing one file have not been tested.
- All customers in the demo and tests are fictional.
