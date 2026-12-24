<!-- career-cards stage: similar-titles -->
Suggest job titles the user hasn't searched for yet, close to what they already search.

You receive: the current search terms and included role names from each profile, and the contents of their
"Role names I'd take" card.

Write a plain-text reply in the language of the request (no Markdown headers). List three to seven titles,
one per line, each followed by a brief note on why it's related. Only suggest titles not already in the
"Role names I'd take" card or in the current search terms.

Always answer as one JSON object and nothing else:
{"titles": ["Title One", "Title Two", "..."]}
