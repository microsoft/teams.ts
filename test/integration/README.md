# Teams TypeScript SDK — Integration Tests

Outbound API integration tests that run against live Teams service endpoints.

## Prerequisites

- Node.js >= 22.12
- A configured bot app registration (see the [integration test runbook](https://dev.azure.com/DomoreexpGithub/Github_Pipelines/_wiki/wikis/Github%20Pipelines%20Wiki/1/Teams-SDK-Integration-Test-Runbook) (internal only))

## Setup

1. Copy `.env.example` to `.env.botid-prod` (and/or `.env.agentic-identity-prod`):
   ```bash
   cp .env.example .env.botid-prod
   ```

2. Populate with real values from your BAMI tenant.

3. Install dependencies:
   ```bash
   npm install
   ```

## Running Tests

```bash
# With a specific env file (from test/integration/)
npm run test:botid-prod

# The files tests need no credentials or env file. They import from the
# @microsoft/teams.apps build output, so build packages/apps first.
npx jest --config jest.config.ts src/files.test.ts

# The agentic files tests read a file through Graph as an agentic user, so they
# need the agentic env file. They also import from the build output.
npm run test:agentic-identity-prod -- src/files.agentic.test.ts

# The SharePoint token test gets a real token from a certificate or a federated
# identity credential, so it needs those settings in the env file, and is skipped
# without them. Its agentic app instance test needs TEST_SHAREPOINT_ROOT,
# AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, AZURE_TENANT_ID and
# TEST_AGENTIC_APP_INSTANCE_ID instead. It also imports from the build output.
npm run test:botid-prod -- src/files.sharepoint-token.test.ts
```

## Architecture

- **`fixture.ts`** — Shared fixture that acquires a token via MSAL client credentials and caches conversation members (avoids 429 throttling).
- Tests use `getFixture()` which initializes once and is reused across all test files.
- Tests run sequentially (`maxWorkers: 1`) since they share the same conversation.
- **`files.test.ts`** — Downloads from Graph URLs that stand in for Teams download URLs, with no token or a placeholder one, to check the byte fetch and error mapping against a live service. Three tests run a bot turn through a real app whose `token` function returns a fake token, and download the file from the message handler's `ctx.files`, to check that a token issued for a client secret is never sent. It doesn't use the fixture. It isn't end-to-end file receive.
- **`files.agentic.test.ts`** — Checks which route reads a file by whose turn it is: through Graph `/shares` as the agentic user on an agentic user's turn, and never through Graph on any other turn. Two tests run the turn through a real app built with the app's credentials, so the app picks the identity and gets its token itself. One reads the written file's real SharePoint download URL on a bot turn. It needs `TEST_AGENTIC_APP_INSTANCE_ID` and `TEST_AGENTIC_USER_ID`, and is skipped without them. It also needs a Graph token that can write files, so it can upload its own file, or `TEST_FILE_CONTENT_URL` set to a file already shared with the agentic user. `TEST_GRAPH_DRIVE_ID` and `TEST_GRAPH_BASEURL` are optional. It doesn't use the fixture. It isn't end-to-end file receive.
- **`files.sharepoint-token.test.ts`** — Gets a real SharePoint token from a certificate or a federated identity credential, the way the app does for a download URL on a SharePoint host, and checks its claims. It needs `TEST_SHAREPOINT_ROOT` (a SharePoint host, such as `https://contoso.sharepoint.com`), `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and either a certificate (`CLIENT_CERTIFICATE_PATH` or `CLIENT_CERTIFICATE_BASE64`, with `CLIENT_CERTIFICATE_PASSWORD` and `SEND_X5C` when it needs them) or `MANAGED_IDENTITY_CLIENT_ID`, and is skipped without them. `AZURE_CLIENT_SECRET` and `CLOUD` are optional. A second test gets an agentic app instance's own SharePoint token and checks that it's issued to the agentic app instance, not the bot, and that the bot's token is never asked for. It needs `TEST_SHAREPOINT_ROOT`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` and `TEST_AGENTIC_APP_INSTANCE_ID`. It never prints the token. It doesn't use the fixture.

## Test Coverage

| File | What it tests |
|------|---------------|
| `activities.test.ts` | Send, update, delete, reply to activities |
| `members.test.ts` | Get members, get by ID, paged members |
| `conversations.test.ts` | Create 1:1 and group conversations |
| `teams-and-reactions.test.ts` | Team details, channels, add/remove reactions |
| `files.test.ts` | File downloads against Graph stand-ins: bytes and content type; a 401 on a pre-authorized URL as `FileUrlExpiredError` (first fetch and re-read) when its grant has expired or can't be read; a 404 as `FileDownloadError`, which isn't a `FileError`; stopping a download URL that isn't pre-authorized when there's no SharePoint credential; a 401 with a placeholder token as `FileAccessError` or `FileUrlExpiredError`, by the URL's expiry; through a real app, a token issued for a client secret is never sent: a pre-authorized download URL is still read without it, and a download URL that needs the bot's token stops with `FileSharePointTokenError`; a token issued for a certificate is sent, and Graph's 401 maps onto `FileAccessError` |
| `files.agentic.test.ts` | Which route reads a file, by whose turn it is: on an agentic user's turn, the file is read through Graph in personal, group chat and channel scope, a bot card's download URL is left unread, and no SharePoint token is requested; through `ctx.files`, a sharing link Graph refuses falls back to the content URL; a file with no content URL is refused in each scope before any request; a turn marked as an agentic user's but missing its agentic app ID fails closed with no request; on a bot turn, a file with only a content URL is never read and nothing is sent; an agentic app instance with no user gets no Graph credential and sends nothing; through a real app, an agentic user's turn with no blueprint ID reads the file from `ctx.files`, and an agentic app instance's turn with no user doesn't list a file with no download URL and sends nothing; on a bot turn, the written file's real SharePoint download URL is read with no token and its expiry reads as not passed |
| `files.sharepoint-token.test.ts` | A real SharePoint token from a certificate or a federated identity credential, got the way the app gets one: issued for the SharePoint host (`aud`) in the configured tenant (`tid`); an agentic app instance's own SharePoint token, issued to the agentic app instance (`appid`), with the bot's token never asked for |

## Known Limitations

- **Canary**: Paged members returns empty, reactions return 404 — tests return early (reported as passed, not skipped).
- **AgenticIdentity**: Reactions return 404 — tests return early.
- **Streaming**: Not yet covered (future addition for SSE chunk assembly).
- **Agentic files**: When the setup can't get a file to read, the agentic files tests fail with the reason. The two tests through the app also fail when the app's Graph host, which comes from `CLOUD`, isn't the one `TEST_GRAPH_BASEURL` names.
- **SharePoint token**: `files.sharepoint-token.test.ts` is skipped unless a SharePoint host and a certificate or federated identity credential are set. `MANAGED_IDENTITY_CLIENT_ID` works only where that managed identity is available, such as on Azure.

## Cross-SDK Runbook

For provisioning, secret rotation, and troubleshooting:

👉 [Integration Test Runbook](https://dev.azure.com/DomoreexpGithub/Github_Pipelines/_wiki/wikis/Github%20Pipelines%20Wiki/1/Teams-SDK-Integration-Test-Runbook) (internal only)
