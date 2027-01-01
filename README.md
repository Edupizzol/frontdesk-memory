# Front Desk Memory

A front desk agent for small businesses that remembers each customer, corrects what changed, and forgets when asked.

Built for [Future AGI Hacks](https://spaces.geekroom.co.in/hackathons/future-agi-hacks), Track 2: Best agent that remembers. Work on this project started on 1 January 2027; nothing was built before the event.

## Status

Early. The memory core works and is tested. The chat agent, owner approval, calendar and Future AGI tracing are not built yet.

## Run it

Needs Node.js 22.18 or later. No API key is needed yet.

```bash
npm ci
npm test
npm run demo
```

## How memory works

Facts live in [Omega Memory](https://github.com/future-agi/omega), in an encrypted file. The key sits next to it, as `<file>.key`, so protect both.

- **Remember:** each fact has a field, a value and the chat it came from.
- **Correct:** a new value replaces the old one, so the agent never sees two addresses for one person.
- **Forget:** erases the fact and its older values, then checks that nothing is left. Erasing only the latest record would leave the old address on disk.
- **Limits:** only a fixed list of fields can be stored. Clinical details have no field and are refused.

Facts are read by field, so recall uses no AI tokens.

## Known limits

- The field list cannot stop someone from typing a sensitive detail into an allowed field.
- Writes are queued inside one process. Two servers sharing one file have not been tested.
- All customers in the demo and tests are fictional.
