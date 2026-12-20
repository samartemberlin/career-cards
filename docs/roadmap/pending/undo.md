# Undo the last bot action on a card

**Problem:** the bot acts without asking ([bot.md](../../bot.md), rule 2). A wrong move, especially a refilter that moves many cards, can only be fixed by hand.

**What we want:** *"undo"* on a card reverts the last bot action requested on that same card, including every card that action moved elsewhere.

**Approach:** needs its own design first: what each action records (in Trello only, no outside state), how undo tells the bot's moves from the user's later moves, and what happens when the user changed a card in between.
