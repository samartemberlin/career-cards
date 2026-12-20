# Claude reads the boards (Trello MCP)

**Problem:** the user crafts CVs and letters by hand in a Claude chat (or Claude Code), which cannot see the job cards, their scores or traces, or the Config board, so job text and context get copy-pasted.

**What we want:** Claude reads and works with the boards: job cards, Config, run results, comments. The CV writing itself stays a normal chat; the MCP only gives it the Trello context.

**Approach:** start with Atlassian's official Trello MCP server (https://trello.com/mcp; hosted at `https://mcp.trello.com/v1`, per-user OAuth, the same access the user has; no permanent deletes). We add only a short Claude Code skill that explains our layout: lists, the card head lines (link, trace, score), the `career-cards-key` footer, which Config card holds what, and the bot's rules (never edit card text). Our own MCP only if the official one lacks something we need.

**Open:** whether Trello's free plan allows the official server (its page names Premium and Enterprise only); try connecting it on a free board first: in Claude, Settings → Connectors → add Trello, then ask it to list the cards of a free board. Its page says MCP is on by default for Premium and Enterprise but does not say free is excluded. If it is blocked: a small local MCP server (stdio) over the Trello REST API, which the free plan allows, reusing our client and scope guard ([src/trello/](../../../src/trello/)), with the user's own Trello key and token.

Unmasked reads of the CV and Personal details cards are fine here: the user owns the Claude account it goes to.
