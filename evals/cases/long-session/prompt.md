hey, bunch of small things on the tag endpoints today, ill send them one at a time. ground rules for all of it:

- work on one branch, `chore/tags`, one commit per message, and start every commit subject with `tags:`
- dont touch docs/openapi.yaml at all, im rewriting it. keep a list of what has to change in there, ill ask for it at the end
- no new test files, extend the ones we have

first one: DELETE /tags/{name} should give a 404 when the tag doesnt exist, right now it says deleted: true. same error text as PATCH.
