# Agent: Stream

A test application that demonstrates streaming functionality.

- Send any message for the normal single-stream demo with a final Adaptive Card and suggested actions.
- Send `simple-card` to send a minimal Adaptive Card outside the streaming flow.
- Send `extended-markdown` to stream a release-status update where every delta sets `textFormat: 'extendedmarkdown'` — the task list and strikethrough render as they stream, which plain markdown can't do (validates PR #762).
- Send `multi-stream` to create two independent responses in sequence: the first uses default thread placement and includes a final Adaptive Card; the second uses `matchLevel`. Both are explicitly closed.
- Send `concurrent-streams` to run the default stream and a created `matchLevel` stream together, explicitly closing both before the handler returns.

In channels, both placements stay in the inbound post's thread. In a chat, `matchLevel` stays at the incoming message's level.

## Teams CLI

Use the official Teams CLI (`@microsoft/teams.cli`) to create and manage the Teams app for this sample:

```bash
npm install -g @microsoft/teams.cli
teams --version
teams login
```

Expose this sample's local `/api/messages` endpoint with a tunnel, then create the Teams app:

```bash
teams app create --name "stream" --endpoint "https://<your-tunnel>/api/messages" --env .env --json
```

The CLI writes `CLIENT_ID`, `CLIENT_SECRET`, and `TENANT_ID` to your `.env` file and prints an install link for Teams.

## Run

```bash
$: npm run dev
```
