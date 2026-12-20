# Undo the last bot action on a card

**Problem:** the bot acts without asking ([bot-actions](bot-actions.md), rule 2). A wrong move, especially a refilter that moves many cards, can only be fixed by hand.

**What we want:** `/bot undo` on a card reverts the last bot action asked on that same card, including every card that action moved elsewhere. No state outside Trello.

## Approach

It generalises what #106 already does for refilter (marker comments, Trello history, re-read before acting) to every action that moves cards.

**1. Every moving action records itself.**
- Its **operation id** is the id of the comment that asked for it (already in the reply marker).
- Each moved card gets the usual bot comment (*"Moved to Irrelevant: excluded word Werkstudent"*) ending in an invisible line, the same form as the [hidden marker](hide-reply-marker.md): operation id and the list the card came from.
- The reply on the asking card carries the operation id and how many cards moved.

**2. `/bot undo`** takes the newest reply on this card whose operation moved anything.
- **Candidates:** only cards carrying that operation id. The bot moves cards only into Closed and Irrelevant, so it reads those two lists' cards and their comments: a bounded search, not the whole board.
- **Check per candidate**, all three or skip: its newest bot move comment is from this operation; it is still in the list the bot moved it to; its Trello history shows no move by anyone but the bot account after that operation.
- **Move back** to the recorded list; if that list is archived, the card stays.
- **Reply:** *"Moved 37 cards back. Left 2 alone because you moved them since: …"*

**Example:** you move card A, then refilter moves B, C and D, then you ask for undo. A carries no operation id, so it is never a candidate. B, C and D carry refilter's id and their last move is the bot's, so they go back. Had you dragged C after the refilter, C's last move would be yours, so C stays and the reply says so.

**Why it works:** the bot acts as its own Trello member (`BOT_USERNAME`, a separate account from the user's), so every action in a card's history says who did it. The gate already relies on this to ignore the bot's own comments.

## Edge cases

- Undo is itself an operation recorded the same way, so undoing an undo redoes.
- An action that only commented has nothing to undo; the reply says so.
- Plain *undo* means the newest moving action asked on this card; an older one can be named (*"undo the refilter from Dec 21"*).
- Large operations get refilter's time limit, partial reply and "ask again to continue", and the same re-read of each card right before moving it.
