# One Config board instead of Profiles and System

**Problem:** settings, sources and run status live on a System board, profiles on a Profiles board. Two boards to find things on, for little reason.

**What we want:** the Profiles board is renamed **Config** and gains two lists, **Config** (Settings, Sources, Minimum score) and **Runs** (run status cards). The System board goes away.

**Approach:** onboarding creates the new layout; existing users move the cards once (a tool or written steps). Config reading ([config.ts](../../../src/trello/config.ts)), run status ([status.ts](../../../src/run/status.ts)), the relay's board ids and the template's variables all change from three boards to two.
