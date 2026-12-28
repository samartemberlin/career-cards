# One Settings board instead of Profiles and System

**Built in:** settings-board (PR pending)

Merged the Profiles and System boards into a single **Settings** board. Profile lists are prefixed with 👤;
⚙️ System holds the Settings and Sources cards; ⚙️ Runs holds run status cards. `SYSTEM_BOARD_ID` is optional —
existing three-board deployments keep working unchanged. New onboarding creates two boards (Jobs + Settings).
Robust YAML parsing: no-fence fallback, multi-format fences, "did you mean" for unknown keys. Active card optional.
