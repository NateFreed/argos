# Standing rules for briefs

These rules are loaded into the writing prompt (src/briefs/index.ts), and the gather step
(src/briefs/gather.ts) follows them. They are a sensible default: edit them to taste, and change
a rule here first, then the code.

## All briefs
- Lead with what needs the owner: time-sensitive or important emails not yet answered, and open decisions.
- Short and compact. No exhaustive lists: name the big items, count the small ones ("plus 4 smaller tasks").
- On screen it is one text block with short subheadings, not a stack of cards to scroll.
- Plain and warm, never chatty. Use only the facts given; invent nothing.
- The spoken script says the same things in the same order, in spoken English, with no lists or markdown.

- **Notes** last: FYI mail (a payment received, a confirmation, a notable update), one short line each, at most 4, only notable ones. Never newsletters or ads, never anything that needs an answer (that is "Needs you"). Skip the section when there are none. Notes are on screen only: the spoken script doesn't read them.

## Evening brief
1. **Needs you** first: unanswered important or time-sensitive emails (high priority, or needs a reply, not done) and open decisions. If there are none, say so in one line.
2. **Tomorrow** next: a concise picture of the day. Spell out only the big decisions and action items: deadlines, events, urgent or due-tomorrow tasks, carried-over items that still matter. Don't list every small task.
3. **Don't recap today.** Mention something done today only when it matters for tomorrow (e.g. the draft is finished and it's due tomorrow).
4. Spoken script: at most 120 words.

## Morning brief
- Same spirit: decisions and replies first, then what must happen today, then the schedule. Skip empty parts. At most 150 words spoken.
