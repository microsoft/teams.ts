# @microsoft/teams.apps

<p>
    <a href="https://www.npmjs.com/package/@microsoft/teams.apps" target="_blank">
        <img src="https://img.shields.io/npm/v/@microsoft/teams.apps/latest" />
    </a>
    <a href="https://www.npmjs.com/package/@microsoft/teams.apps?activeTab=code" target="_blank">
        <img src="https://img.shields.io/bundlephobia/min/@microsoft/teams.apps" />
    </a>
    <a href="https://www.npmjs.com/package/@microsoft/teams.apps?activeTab=dependencies" target="_blank">
        <img src="https://img.shields.io/librariesio/release/npm/@microsoft/teams.apps" />
    </a>
    <a href="https://www.npmjs.com/package/@microsoft/teams.apps" target="_blank">
        <img src="https://img.shields.io/npm/dw/@microsoft/teams.apps" />
    </a>
    <a href="https://aka.ms/teams-sdk-ts" target="_blank">
        <img src="https://img.shields.io/badge/📖 docs-open-blue" />
    </a>
</p>

Build Microsoft Teams agents, tabs, message extensions, and proactive notification services in TypeScript.

`@microsoft/teams.apps` handles Teams activity routing, request auth, replies, proactive sends, Graph access, OAuth sign-in, plugins, and HTTP hosting so you can focus on your app behavior.

Read the full docs at [aka.ms/teams-sdk-ts](https://aka.ms/teams-sdk-ts).

## Install

```bash
npm install @microsoft/teams.apps
```

A .pfx or .p12 certificate for file downloads (`CLIENT_CERTIFICATE_PATH` or `CLIENT_CERTIFICATE_BASE64`) also needs `npm install node-forge`; a PEM certificate doesn't.

## Hello Teams agent

```ts
import { App } from '@microsoft/teams.apps';

const app = new App();

app.on('message', async ({ activity, reply }) => {
  await reply(`You said: ${activity.text}`);
});

app.start().catch(console.error);
```

By default, the app receives Teams activities at `/api/messages`.

For local-only testing without Teams service token validation, set `dangerouslyAllowUnauthenticatedRequests: true` or
`DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS=true`.

## Use your existing server

`@microsoft/teams.apps` can start its own HTTP server, or plug into an existing server/framework with an HTTP adapter.

```ts
import express from 'express';
import { App, ExpressAdapter } from '@microsoft/teams.apps';

async function main() {
  const server = express();

  server.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  const app = new App({
    httpServerAdapter: new ExpressAdapter(server),
  });

  app.on('message', async ({ activity, reply }) => {
    await reply(`You said: ${activity.text}`);
  });

  await app.initialize(); // registers /api/messages on your server

  server.listen(process.env.PORT || 3978);
}

main().catch(console.error);
```

See the [HTTP adapter examples](https://github.com/microsoft/teams.ts/tree/main/examples/http-adapters) for framework integration samples.

## Proactive messaging

Pass `serviceUrl` in the existing send or reply options to route an individual
proactive activity to the Teams backend service URL for its conversation.

```ts
await app.send(conversationId, 'Proactive notification', { serviceUrl });

// Use channelData.chat.id or channelData.channel.id for chatOrChannelId,
// and channelData.replyChain.id for rootMessageId.
await app.reply(chatOrChannelId, rootMessageId, 'Threaded reply', { serviceUrl });
```

Omitting `serviceUrl` or passing `undefined` uses the app's configured service URL.
An override affects only that call, including when calls overlap; it does not
change `app.api.serviceUrl` or remember inbound service URLs. You can combine
`serviceUrl` with `agenticIdentity` in the same options object.

## Examples

See the [examples folder](https://github.com/microsoft/teams.ts/tree/main/examples) for agents, tabs, message extensions, proactive messaging, Graph, AI/MCP, A2A, and more.
