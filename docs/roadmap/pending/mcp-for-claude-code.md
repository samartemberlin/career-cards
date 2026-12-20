# Claude Code uses the boards

**Problem:** applying (tailored CV, cover letter, interview prep) happens in Claude Code with career-ops, which cannot see the job cards, their scores or traces, or the Config board.

**What we want:** Claude Code reads job cards, Config and run results, and can comment.

**Approach:** start with Atlassian's official Trello MCP server (https://trello.com/mcp; hosted at `https://mcp.trello.com/v1`, per-user OAuth, the same access the user has; no permanent deletes). We add only a short Claude Code skill that explains our layout: lists, the card head lines (link, trace, score), the `career-cards-key` footer, which Config card holds what, and the bot's rules (never edit card text). Our own MCP only if the official one lacks something we need.

**Open:** whether Trello's free plan allows MCP access (the page names Premium and Enterprise only). Claude Code reads the CV and personal details card directly: fine for the user's own Claude, but not something the bot's masking covers.
