# MCP server so Claude Code can use the boards

**Problem:** applying (tailored CV, cover letter, interview prep) happens in Claude Code with career-ops, which cannot see the job cards, their scores or the user's Profiles.

**What we want:** a small MCP server that lets Claude Code read job cards, Profiles and run results, and add comments, with the same scope guard and masking as the bot.

**Files likely involved:** `src/trello/` (client, scope guard), `src/privacy.ts`.
