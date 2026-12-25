# Hide the reply marker line

**Problem:** every bot reply ends with `career-cards-reply: <id> …`. Users don't need it, but the bot does: it is its memory for dedup and daily limits ([marker.ts](../../../src/bot/marker.ts)).

**What we want:** the line is invisible on the card.

**Approach:** tested on a real board (Dec 2026): a Markdown link whose text is one zero-width non-joiner (U+200C) renders as nothing, e.g. `[‌](https://career-cards.invalid/r/<id>/<class>)`. Parse and write that form; keep reading the old line for existing comments. The relay's own-comment detection must match too.

**Result:** built in `bot-actions` branch, PR #112. `marker.ts` writes the ZWNJ link form; `readMarker` parses both old (`career-cards-reply: …`) and new forms. The relay gate was updated to match the new form.
