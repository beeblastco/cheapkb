# cheapkb

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Cost-effective multimodal knowledge base on AWS. Upload documents and images, then search them with text, an image, or both.

Live web app: https://cheapkb.beeblast.co

API: https://api.cheapkb.beeblast.co/v1

## Features

- Upload PDF, Word (.docx), Markdown, text, JPEG, PNG, WebP, and GIF files
- Search with natural language, an image, or combined text and image
- Filter results by document metadata
- Track processing status, usage, and plan allowance
- Search from Claude Code, Broods, or any MCP 2026-07-28 client
- Replace, retry, edit, and delete uploaded content
- Organize documents in folders, drag them between folders, and limit an agent key to one folder
- Keep each user's content and search results isolated

## Quickstart

Prerequisites: [Bun](https://bun.sh), Node.js 22.18 or later (the `scripts/*.ts` checks run TypeScript directly), [Rust](https://rustup.rs), [cargo-lambda](https://www.cargo-lambda.info), AWS credentials, and Cohere Embed v4 access through Amazon Bedrock. The Lean proofs need [elan](https://github.com/leanprover/elan).

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y   # skip if you have Rust
pip install cargo-lambda                                                  # or: brew install cargo-lambda/tap/cargo-lambda
bun install
bun install --cwd web
cp .env.example .env
bunx sst dev
```

Start the web app against a non-production stage, such as the one `bunx sst dev` deploys. Production rejects tokens issued to localhost.

```bash
cd web
API_URL=https://<your-stage-api-url>/v1 bun run dev   # http://localhost:5173
```

Uploads from localhost also need `VITE_STORAGE_ORIGIN` and an S3 CORS rule for localhost, so test uploads on the deployed web app.

## Configuration

Copy [.env.example](.env.example) to `.env` and provide the required values. See [Deploy](docs/DEPLOY.md) for the deployment steps.

## API

The `/v1` API supports uploads, search, documents, folders, tags, account usage, account details, and MCP keys. All routes except `/mcp` take a bearer token: a 30-day session token from `POST /session`, or a Shoo ID token. See [OpenAPI](docs/openapi.yaml) for request and response examples.

## MCP

Claude Code, Broods and other MCP clients can do what you do in the web app: search, add, retag, move, reindex and delete documents, manage folders and tags, read usage, and, with an admin key, manage keys and delete all data. The server speaks MCP 2026-07-28 only, so clients that still need the 2025 `initialize` handshake, such as Codex 0.166, can't connect yet. Create an MCP key in the web app under Settings, then:

```bash
claude mcp add --transport http cheapkb <API_URL>/mcp --header "Authorization: Bearer <MCP_KEY>"
```

For Broods, run `broods env set CHEAPKB_MCP_KEY` and add:

```ts
defineMcp({
  name: "cheapkb",
  url: "<API_URL>/mcp",
  headers: { Authorization: "Bearer ${CHEAPKB_MCP_KEY}" },
});
```

Each agent gets its own named key, so making a new key never cuts off another agent. A key can be limited to one folder and has permissions, and an agent only sees the tools its key allows:

| Permission        | Tools                                                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| read (every key)  | `search`, `list_documents`, `get_document`, `get_document_text`; without a folder also `list_tags`, `get_usage`, `get_account`                                                                |
| write             | `add_document`, `create_upload`, `update_document`, `rename_document`, `reindex_document`, `create_folder`, `move_documents`, `move_folder`; without a folder also `create_tag`, `update_tag` |
| delete            | `delete_document`, `delete_folder`; without a folder also `delete_tag`                                                                                                                        |
| admin (no folder) | `list_keys`, `create_key`, `revoke_key`; with delete also `delete_all_data`                                                                                                                   |

New keys get read, write and delete unless you pick otherwise, and keys made before named keys keep exactly that. Admin is off by default: an agent with it, or text inside a document that steers it, can wipe the account or revoke your other keys, so give it only to agents you trust with that. A key an admin key makes never gets more than the admin key has, and `delete_all_data` needs both admin and delete plus `confirm: "delete all data"`. A folder key works only inside its folder and cannot move or delete the folder itself. `search` takes text, an image, or both. `add_document` refuses content you already stored under another name and takes files up to about 4 MB, since a Lambda request is capped at 6 MB and PDFs and images travel as base64; `create_upload` returns the web app's upload form for larger files.

## Verify changes

```bash
bun run check          # oxlint, knip, prettier, tsc, cargo fmt, clippy and test, vitest
bun run web:build      # the CI build: placeholder API URL and PostHog key
bun run bundle:check   # initial and total JS against scripts/bundle-budgets.json
bun run perf:check     # boots the build in headless Chromium, renders against scripts/render-budgets.json
cd proofs && lake build && lake exe vectors   # Lean proofs and the vectors the tests use
```

`perf:check` needs Chromium: run `bunx playwright-core install --only-shell chromium` once, or set `CHROME_PATH`. When a size or render change is intended, re-record with `bun run bundle:record` or `bun run perf:record` and say why in the PR.

The safety of the upload and tag caps, embedding counter, storage accounting, billing, rate limits and document lifecycle is proved in Lean 4. See [Proofs](proofs/README.md).

## Deploy

```bash
bunx sst deploy --stage production
```

See [Deploy](docs/DEPLOY.md) for configuration and CI deployment.

## Documentation

- [How CheapKB works](docs/ARCHITECTURE.md)
- [Using the web app](docs/FRONTEND.md)
- [Billing and usage](docs/BILLING.md)
- [Deploy](docs/DEPLOY.md)
- [OpenAPI](docs/openapi.yaml)
- [Proofs](proofs/README.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
