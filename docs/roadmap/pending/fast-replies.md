# Replies in seconds

**Problem:** each `/bot` reply takes 10–30 s, mostly GitHub Actions starting a job (about 22 s), not the webhook or relay (1–3 s).

**What we want:** replies within about 10 s.

**Approach:** an always-on handler (`src/serve.ts`) on the runner VM behind a tunnel, or on Cloud Run, instead of one Actions job per comment. Parked: the current setup costs nothing and works.
