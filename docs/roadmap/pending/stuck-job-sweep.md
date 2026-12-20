# Cancel or retry stuck bot jobs

**Problem:** a job can sit queued forever on the self-hosted runner (seen when the small VM was overloaded, and once as a GitHub glitch with no job created).

**What we want:** stuck jobs are cancelled or retried automatically, and the user sees what happened. Parked until there is a clear need and a clear way to show it on the card; a sweep also costs resources.
