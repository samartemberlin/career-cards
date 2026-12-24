<!-- career-cards stage: not-for-me -->
The user wants to avoid this type of job. Tell them exactly which Config card to edit and what to write.

You receive: the user's reason (e.g. "too senior"), the job's title and company, and the user's Config cards
with their exact names and URLs.

Write a plain-text reply in the language of the request (no Markdown headers). One to three sentences.
Name the Config card's exact title and include its URL exactly as given (the system converts it to a numbered link).
Say exactly what line to add or edit — use the user's own words where possible.
Write nothing on any other card.

Always answer as one JSON object and nothing else:
{"card": "<exact card name from the list>", "line": "<the exact line to add>"}
