# AI file analysis

A Teams bot that reads files attached in personal (1:1) chat and sends the ones it understands to Azure OpenAI.

One message handler covers both paths:

- **Basic (no LLM)** replies with an Adaptive Card describing any file the sample cannot analyze, showing the metadata the file API exposes and the bytes that were downloaded.
- **AI** converts supported text files and images into model input and streams the analysis back.

### Reading the code

Comments label which of two things a given block is doing:

- **`FILE RECEIVE`** is the Teams SDK file API. This is the part worth copying into your own app.
- **`SAMPLE GUARDRAIL`** is this sample choosing what to forward to a model: formats, size caps, files per message, and whether anything is remembered between turns. These are product choices, not SDK or Azure OpenAI requirements. Pick your own.

Most of the code volume here is guardrails. Receiving a file is only `ctx.files.list()` followed by `download()`.

## Prerequisites

- Node.js
- A Teams bot registration
- A Teams app manifest with `supportsFiles` set to `true` on the bot entry (see [Enable file support in the manifest](#enable-file-support-in-the-manifest))
- An Azure OpenAI deployment, optional. Use a vision-capable model to analyze images. Without one the example still receives, downloads, and reports every file with an Adaptive Card; only the analysis step is skipped, and the card says so.

## Enable file support in the manifest

The bot entry in your Teams app manifest must set `supportsFiles` to `true`:

```json
"bots": [
  {
    "botId": "<your-bot-id>",
    "scopes": ["personal"],
    "supportsFiles": true
  }
]
```

Without it, Teams does not show the attachment UI in the bot's chat, so `ctx.files.list()` never has anything to return.

## Setup

Add these settings to the example's `.env` alongside your bot credentials:

```env
AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com/
AZURE_OPENAI_API_KEY=<api-key>
AZURE_OPENAI_MODEL_DEPLOYMENT_NAME=<deployment-name>
AZURE_OPENAI_API_VERSION=2024-10-21
```

To download files, the bot also needs a credential for file downloads. Set `MANAGED_IDENTITY_CLIENT_ID` for a federated identity credential (FIC), or `CLIENT_CERTIFICATE_PATH` for a certificate. SharePoint doesn't support tokens issued for a client secret for file downloads. Starting March 1, 2027, they get HTTP 401. The bot keeps using its client secret for everything else. A bot that authenticates with its own managed identity needs nothing more. Without one, only pre-authorized download URLs are fetched. See [Configure a download credential for bots](https://microsoft.github.io/teams-sdk/typescript/in-depth-guides/file-handling/receiving-files#configure-a-download-credential-for-traditional-bots).

Run:

```bash
npm run dev --workspace=@examples/ai-file-analysis
```

## What happens to an attached file

1. `ctx.files.list()` returns the files on the incoming activity. Images pasted into the message are listed alongside attached files, with `attachmentStyle: 'inlineImage'`. To filter by type, use filter options, e.g. `ctx.files.list({ attachmentStyle: 'file' })`.
2. Each file is downloaded once and reused from memory, rather than refetched through the short-lived URL.
3. `classifyFile` sorts each download into `text`, `image`, or `unsupported`.
4. Unsupported files get the basic Adaptive Card. No model call is made for them.
5. Supported files become OpenAI content parts and are sent in a single request, and the reply is streamed to Teams.

Image bytes are sent inline as a data URI rather than as a link, so the download URL is never handed to the model.

## Where the bytes come from

A file arrives as metadata, not as bytes. Which route turns that metadata into bytes depends on who is reading it.

- **A bot reads through the download URL.** Teams provides a URL on the attachment and the SDK fetches it directly, shown in this example. It sends a SharePoint token for the bot with the request when it can get one (see [Setup](#setup)). Without one, it only fetches a pre-authorized download URL.
- **An agentic user reads through Microsoft Graph.** The SDK resolves the file through Graph's `/shares` endpoint using the agentic user's token. When the attachment carries the file's sharing link in `downloadUrl`, the SDK reads the file through that link, and reads `contentUrl` once if Graph refuses the link read with a 400, 403 or 404. Reading a file through its sharing link adds the agentic user to the people the link gives access to, with the access the link grants (which can include edit), until the file's owner removes it.
- **A pasted image reads through the Bot API.** The SDK downloads it with the same token the app uses to reply in that conversation, not Graph. Some image formats, such as BMP and AVIF, cannot be converted by the Teams service, so Teams shows a placeholder, and they cannot be downloaded. For those, `download()` throws `InlineImageTransformationError`. Teams saves a pasted GIF as a static PNG, so it is listed as `.gif` and `image/gif` but downloads as a PNG.

### The download URL expires, and that is final

A download URL is short-lived, on the order of an hour, and the exact lifetime varies per URL, so do not depend on a number. Once it lapses `download()` raises `FileUrlExpiredError` and those bytes are unreachable: the file has to be sent again.

So download when the file arrives, as this sample does, instead of storing an `IIncomingFile` to read later. Anything that delays the read can outlive the URL: a job queue, a retry with backoff, or a step that waits on a person.

Not every refusal means the URL expired. When the bot sent its SharePoint token, `FileUrlExpiredError` is thrown only when the URL's own expiry says it has passed, and any other `401` or `403`, including one whose expiry can't be read, throws `FileAccessError` with actor `app`. When no token was sent, a `401` or `403` throws `FileUrlExpiredError` unless the URL's expiry is known not to have passed. When the URL hasn't expired, sending the file again likely won't help. A missing file, throttling, and other error statuses raise `FileDownloadError`, a plain `Error` rather than a `FileError`. If the bot can't get a SharePoint token for a URL that needs one, `download()` raises `FileSharePointTokenError` and sends nothing.

### Agentic users

Sideloading this sample will not reach an agentic user. An agentic user receives activities on its blueprint's notification URL rather than at your bot endpoint, and needs the delegated Graph permission `Files.Read.All` consented on that blueprint by an administrator. With it, the agentic user can read only files its own identity has been granted access to, including a file it receives a sharing link for. If you have one, point its notification URL at this sample. To provision one, see the [Microsoft Agent 365 documentation](https://learn.microsoft.com/microsoft-agent-365/) and [inheritable permissions](https://learn.microsoft.com/entra/agent-id/concept-inheritable-permissions).

Unlike the sideloaded 1:1 bot, an agentic user also receives files in group chats and channels, from messages that @mention it. The handler code is unchanged: `list()` then `download()`, with the SDK selecting the agentic user's token rather than the app's. A failed Graph read raises `FileCredentialError` when no credential was available, or `FileAccessError` when the service refused. Both name the identity involved and link its permissions documentation. Any other failed status raises `FileDownloadError`, with Graph's own text in `details`.

## Limits

The sample accepts up to five files per message. Text input is capped at 100 KB per file and 250 KB per message, and images at 1 MB each. Supported image formats are PNG, JPEG, GIF, and WebP. Anything skipped or truncated produces a message explaining why.

Because `download()` buffers the whole file first, these caps bound what reaches the model, not network transfer or process memory.

## Scope

The AI path is stateless: each message is analyzed on its own, so a follow-up cannot silently reuse files the user did not attach, and images are not resent on later turns. This is a **`SAMPLE GUARDRAIL`**, not an SDK or Azure OpenAI constraint. Your app can keep conversation state; this example opts out so every analysis traces to the files on the message that triggered it.

There are no tools, citations, feedback, or follow-up suggestions here. See the [`ai-mcp`](https://github.com/microsoft/teams.ts/tree/main/examples/ai-mcp) sample for those.
