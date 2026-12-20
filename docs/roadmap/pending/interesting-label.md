# Interesting label on cards that entered To apply

**Problem:** a card that leaves To apply (to Closed, Rejected, …) no longer shows that the user once wanted it, so missed chances and later patterns are invisible.

**What we want:** every card that ever entered To apply carries the `Interesting` label, kept wherever it goes next.

**Approach:** a Trello automation rule on the Jobs board ("when a card is added to list To apply by anyone, add the label Interesting"), no bot code. There is no public API to create rules, so the user sets it up once; steps in the [user guide](../../user-guide.md#your-boards). It runs only on moves into To apply, well within the free plan's 250 automation runs a month.

**Fallback:** if the run limit is ever hit, the nightly run adds the label to cards in To apply and later lists that lack it.

**Independent of** [bot-actions](bot-actions.md): can be done today.
