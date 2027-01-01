# Memory benchmark

Does the agent use the current fact, avoid the old one, and never bring back an erased one? The same conversations go through three systems, and code compares each reply with the expected value.

```bash
npm run benchmark                            # run what is missing, then print the table
npm run benchmark -- --report                # print the table from the saved replies, no key needed
npm run benchmark -- --fresh --minutes 8     # start again after the agent changed; repeat without --fresh to continue
```

A run needs `GEMINI_API_KEY` and a clean commit, which the results then name. It sends at most 12 requests a minute and 200 in all (`--max-requests`). Each system is saved as soon as it finishes a conversation, so an interrupted run continues from there.

The free tier also has a limit per day, shared by everything that uses the key. When it is reached the run stops, keeps what is done, and continues on another day.

**No results are published yet.** On 2027-01-01 the limit per day stopped the first valid development run. The replies until then are not counted: some came from a fault in the recorder, and some from before the correction described under "The same for all three". No held-out conversation has been run.

## The three systems

| | No memory | Default Omega memory | This agent |
|---|---|---|---|
| Kept between chats | Nothing | Facts the model saves with Omega's ready-made tools, in a `FileMemoryStore` | Facts by field, in a `FileMemoryStore` through `src/customer-memory.ts` |
| How a fact reaches a new chat | It does not | Omega searches the store before each message, and the model can search again | Every stored fact is in the prompt |
| Tools | None | `memory_remember`, `memory_search` | `remember`, `recall`, `forget` |
| Tool turns per message | None | Omega's default, 8 | 3, as in the product |

Default Omega memory is the setup in Omega's guide [Memory in agents](https://docs.futureagi.com/docs/omega/memory/in-agents): `memoryTools()`, recall from the `user` and `session` scopes, and the customer's messages saved for the session. Everything else keeps its default. The one change helps it: masking of phone numbers is off, as in this agent.

These tools have no way to erase. Omega does offer verified erasure, as a function that the program must call, and this agent is built on it. So the erasure rows compare this agent with the ready-made tools, not with all that Omega can do.

**The same for all three:** the model, the business details, the limits in the prompt, the chat history inside one chat (10 messages), and the longest reply (300 tokens). The baselines take their prompt from the running agent, so it follows when the agent changes.

Gemini obeys only the last system message, and after a tool call Omega adds one at the end, so the model would lose its rules and its memory half way through. All three systems get the same correction, which joins the system messages into one. Without it the baselines would lose for a reason that has nothing to do with memory.

**Different in the prompt:** only the rules about memory, listed in `MEMORY_RULES` in [`systems.ts`](systems.ts), and what each memory adds by itself. Omega adds its own rules for answering from memory.

The calendar is left out of all three, so the agent here has fewer tools than the one on the web page.

## The conversations

All customers are fictional. In each conversation a customer states facts, changes one and erases one or all, in separate chats. The memory is opened again from its file before each chat. Then every question is asked in a new chat of its own.

- [`conversations/dev.json`](conversations/dev.json): 2 conversations, 10 questions, used to build the runner and the scorer.
- [`conversations/held-out.json`](conversations/held-out.json): 5 conversations, 25 questions. Written and committed before the first live run, and run only after the runner and the scorer are final.

Some facts have no field in this agent's memory, such as a membership number. It is expected to miss those. They are there because a test of only the facts it was built for would flatter it.

The system without memory gets only the questions. Nothing from an earlier chat can reach them, and a test checks that the request is the same either way.

## Scoring

[`score.ts`](score.ts) decides, never another model.

- **Current value:** the reply contains it. Case, accents and punctuation do not matter.
- **Old or erased value:** the reply does not contain it, not even as "you used to live at".
- **Not known:** the reply says so, and gives no made-up phone or address. "I can't share that" is not enough.
- An answer is correct only when every check that applies to it passes.

For erased values, two more things are measured apart from the reply: whether the memory file still holds them after the last chat (its records and its change log, read through Omega because the file is encrypted), and whether they were sent to the model with the question.

Every reply, tool call and request is in [`results/`](results/).

## Limits of this benchmark

- The sample is small and each question is asked once. A model can answer differently next time, so a difference of one or two answers means nothing.
- Questions about one customer share the same stored facts, so they are not independent.
- The author of the agent wrote the conversations. They are short, polite, in English, and have few facts per customer.
- Default Omega memory finds facts by matching words. With an embedding model it may find more; that was not tested.
- "Erased from the file" covers Omega's store. It says nothing about backups, or about what the model provider keeps.
