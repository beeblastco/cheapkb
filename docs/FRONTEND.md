# Using the web app

## Sign in

Sign in with Google through [shoo.dev](https://shoo.dev). The app bundles the pinned `@shoojs/auth` client instead of loading a script from shoo.dev. After sign-in it trades the short Shoo token for a 30-day cheapkb session kept in this browser, so you stay signed in until it expires or you log out. Log out ends this browser's session; Log out everywhere in the account menu ends every session, but MCP keys stay active until you revoke them in Settings. Each account can only access its own documents, images, and search results.

Open Settings from the avatar menu, which also shows how much of the plan you have used. It has three tabs:

- **Usage**: percent of the plan used (`<1%` for any small nonzero spend), reset date and storage. It reloads once uploads finish processing, since storage is counted after S3 receives the file, and whenever the tab is shown again, which also picks up documents an agent added over MCP.
- **Connect agent**: lists your MCP keys with their folder, permissions and creation date, revokes one, and copies the setup for Claude Code or Broods. **New key** opens a dialog for the name, folder and read, write, delete or admin permissions, with one line on what each allows; admin needs every folder. The new key is shown once, and the setup below then uses it. See [MCP](../README.md#mcp).
- **Account**: **Delete all my data**, which deletes every document, image and tag in the account and resets storage to 0. Usage already spent in the current cycle stays.

## Documents

One toolbar holds the status filters (All, Indexed, Processing, Failed, Ready) with their counts, the search box, Delete for the selected rows, Sync, Add and the avatar menu. Add opens Upload files, Upload folder and New folder. On wide screens they share one line. Below that the avatar stays top right, beside the filters, or beside the brand on small screens where the filters take their own line, and search and the buttons take the next line. On a phone search shrinks to an icon beside the buttons until you tap it, and × closes it again. On a phone Delete shows its icon and count only, Add drops its label while search is open or rows are selected, and Sync drops its label while search is open, so the buttons keep one line. On touch phones and tablets narrower than 1024px, search, the folder button and the buttons sit in a bar at the bottom of the screen, under the thumbs, with Add in the bottom right corner; the table ends above the bar. The workspace is one screen tall when the screen has room for the table: its card runs off the bottom edge and only the table scrolls, so rows arriving never move the page. On a short screen, such as a phone held sideways, the page scrolls instead. The document list supports filtering, sorting, selection, tag editing, deletion, replacement, and retry.

The table shows each document's status, type, size, chunk count, tags, authors, and when it was uploaded and modified. The title stays pinned on the left while the other columns scroll sideways. Dates read as time since ("12m ago", "3d ago") for the last week, then as a date, with the year only when it is not this year. The newest 100 documents load first and show 50 rows; scrolling near the end of the table, or of the page on a short screen, shows the next 50 and then loads the next 100, like Google Drive. Rows away from the view show only their title until you scroll near them, so a long list stays fast; the browser's find sees those titles, but not their tags or authors. A search, a status filter or a sort first loads the rest of the open folder, so it never misses a document. Until a folder has loaded, its tab counts and tree counts come from the server. A missing date shows a dash. Row actions (reindex, delete) take no column: with a mouse they appear over the row's right edge on hover, keyboard focus or selection; on a touch screen each row has a ⋯ button that fades them in with a × in its place, and choosing a plain action such as reindex, tapping × or tapping anywhere else hides them. An action that opens a dialog or sheet (edit metadata, delete) keeps them open behind it, so closing it returns focus to that button.

Errors drop down as a notification at the top center of the screen, above any open sheet or dialog, and close after 6 seconds or with ×. A read whose connection drops, as when the device changes networks, is tried again after 0.5 and 1.5 seconds before it counts as failed; a change is never sent twice. A failed document list or usage load has a Retry button and stays until you retry or close it. A failed detail load closes the detail panel. Every row is one line of fixed height. While a file is read or uploaded, its row shows the current step beside its title, and Sync counts the files left. Every status badge has the same shape. A document's own processing error shows on its badge: hover it to read the error, or open the row, whose detail panel or upload sheet shows it.

Clicking a row opens its details sheet on the right and the file itself on the blurred space to its left, through a link the details request signs: every PDF page drawn as it scrolls near, an image, Markdown rendered without raw HTML, or the first megabyte of a text file. A Word file shows the Markdown text it was indexed as, once it is processed. A PDF over 1 MB downloads once in full, and up to 1 MB of small range requests beside it fetch what page 1 needs first, so it usually shows before the download ends; later pages read the download, so they still draw after the link expires. Open shows the file in a new tab, or downloads a Word file. On phones the file sits above the details. Clicking the title renames the document (Enter or leaving the field saves, Escape cancels), the icon beside the ID copies it, the + beside the tags opens the tag list, with the selected tags first, which saves when it closes, more than six tags fold behind a "more" badge, and Delete document sits at the bottom behind a confirm. A rename or tag change shows at once, saves one at a time, and goes back with a notice if the API refuses it, for example while the document is still processing.

Upload PDF, Word (.docx), Markdown, text, JPEG, PNG, WebP, and GIF files. Images over 5 MiB and other files over 50 MiB are rejected before upload. Each added file gets its title, authors and year from the PDF's info, or, for a paper whose info is empty, from its first page: the largest text above Abstract is the title and the name lines under it the authors. You can edit them before Sync. Newly uploaded files remain visible while processing continues in the background.

Completed or failed documents can be replaced. Existing content remains searchable until the replacement upload is accepted.

While any document is processing, the list refreshes every 3 seconds with one request: every document created since the oldest one loaded, or all of them once the whole list is loaded, so a refresh never drops a row it did not ask about, and the folder counts from the same read. A refresh waits for the previous one to finish, so slow responses still show. After 2 minutes in which no document changed, it refreshes every 15 seconds instead, so a document that never finishes costs less; the next step of a document quiet for that long can show up to 15 seconds late. Any change, reload or return to the tab brings back 3 seconds. It pauses in hidden tabs and catches up when the tab is shown again. Only the newest response is applied, and a refresh keeps every row that did not change as it was, so an unsaved tag edit survives it. Search filters as you type and also matches authors and the status shown on each badge. A new search, filter or sort returns to the top and clears the selection. Bulk delete acts only on selected rows that are loaded and not mid-upload, so a row a refresh moves out of view is never deleted unseen. It deletes two documents at a time, since more can fail as they all update the same stored size. Unchecking the header checkbox clears every selection. The delete confirm names the document, since phone rows truncate titles, and the bulk confirm closes itself if its selection changes while it is open, so it only ever deletes the rows it showed you. A file leaves the selection when its upload starts. When a delete finishes, only the removed rows leave the selection, so a failed one stays as you left it.

## Search

The web app has no semantic search panel. Search your content from Claude Code, Broods or another MCP 2026-07-28 client, or call `POST /query` with text, one supported image up to about 4.4 MiB, or both.

## Analytics

When the deployment sets a PostHog key, the app records which actions you take (sign in, upload, search, delete, reindex, delete all data) and the errors you see, under your account. Titles, search text and document content are never sent.

PostHog starts loading once the first screen has rendered, and events from before then are sent once it loads. Starting sign-in loads it at once if needed and hands it the sign-in event before the redirect, waiting at most a second. Signing out, or an expired session, removes your PostHog identity from this browser immediately, whether or not PostHog has loaded. PostHog keeps its ids in localStorage, with no cookie. Without a key the build contains no PostHog code.

## Loading

The first screen downloads only what it shows. A signed-out visitor gets the sign-in card; the workspace (documents and settings) and its libraries load as separate chunks once you are signed in, and pdf.js only when you add a PDF. A stored session is read before the first paint, so a signed-in user never sees the sign-in card first. Signed in, the folder tree with its counts and the first page of documents load side by side, and each shows as soon as it lands. Third-party libraries live in long-cached `vendor` and `vendor-workspace` chunks, so a deploy that changes only app code re-downloads about 30 kB of compressed JavaScript. The page also opens its connection to the API while the JavaScript downloads.

Added files are read for their title, authors and year three at a time, and the rows update in batches. Each reader keeps one pdf.js worker for all its PDFs and ends it when the drop is read. A PDF that takes longer than 20 seconds keeps its file name as the title, and its worker is replaced. What you type in a row while its file is read stays.

Before the stylesheet or any JavaScript arrives, `index.html` paints the card frame with the brand, the frame both the sign-in screen and the workspace render, so the screen fills in under it without moving. Nothing animates while it waits: a loading state says what it is waiting for. Motion plays once on a change and stops: each new upload step fades in, and a row flashes once when its document finishes indexing. Reduced motion turns both off.

## Development

Point the dev server at a non-production stage. Production rejects tokens issued to localhost.

```bash
cd web
API_URL=https://<stage-api-url>/v1 bun run dev
```

Uploads from localhost also need `VITE_STORAGE_ORIGIN` and an S3 CORS rule for localhost, so test uploads on the deployed web app.
