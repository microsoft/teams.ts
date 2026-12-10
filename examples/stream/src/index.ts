/**
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 */

import { MessageActivityInput } from '@microsoft/teams.api';
import { App } from '@microsoft/teams.apps';
import { AdaptiveCard, TextBlock } from '@microsoft/teams.cards';
import { ConsoleLogger } from '@microsoft/teams.common';

const logger = new ConsoleLogger('@examples/stream', { level: 'debug' });

const app = new App({
  logger,
});

// Sample messages for the default single-stream demo.
const STREAM_MESSAGES = [
  '🚀 App installation detected! Starting stream...',
  '📊 Initializing data streams...',
  '✅ Connection established',
  '🔄 Processing background tasks...',
  '📈 System metrics looking good',
  '💡 Ready to assist you!',
  '🌟 All systems operational',
  '📋 Checking configurations...',
  '🔧 Optimizing performance...',
  '✨ Stream test complete!',
];

const FIRST_STREAM_MESSAGES = [
  '[stream 1] Starting the first streamed response. ',
  '[stream 1] Created streams use thread placement by default. ',
  '[stream 1] The handler explicitly closes this stream before starting the next one.',
];

const SECOND_STREAM_MESSAGES = [
  '[stream 2] This independent stream uses matchLevel placement. ',
  '[stream 2] In a chat this stays at the user\'s level; in a channel both streams stay in the post\'s thread. ',
  '[stream 2] The handler explicitly closes this stream too.',
];

const PLACEMENT_STREAM_MESSAGES = [
  'first part. ',
];

const STREAM_FINAL_MESSAGE = 'Final part.';

const EXTENDED_MARKDOWN_MESSAGES = [
  '**Extended markdown stream** — rendering features plain markdown can\'t:\n\n',
  '- [x] Sent with `textFormat: \'extendedmarkdown\'`\n',
  '- [x] Task list items render as real checkboxes\n',
  '- [ ] ~~Under plain markdown these would be literal `[ ]` text~~\n',
  '- [x] Strikethrough renders too\n',
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function normalize(text?: string): string {
  return (text ?? '').toLowerCase().replace(/-/g, ' ');
}

function shouldRunMultiStream(text?: string): boolean {
  return normalize(text).includes('multi stream');
}

function shouldRunExtendedMarkdown(text?: string): boolean {
  return normalize(text).includes('extended markdown') || normalize(text).includes('extendedmarkdown');
}

function shouldSendSimpleCard(text?: string): boolean {
  return normalize(text).includes('simple card');
}

function shouldRunConcurrentStreams(text?: string): boolean {
  return normalize(text).includes('concurrent streams');
}

function createSimpleCard(title = 'Simple Adaptive Card'): AdaptiveCard {
  return new AdaptiveCard(
    new TextBlock(title, { weight: 'Bolder', size: 'Large', wrap: true }),
    new TextBlock('If you can see this card, basic Adaptive Card delivery is working.', { wrap: true })
  );
}

app.on('message', async ({ activity, stream, send, log }) => {
  // Send a minimal Adaptive Card outside the streaming flow.
  if (shouldSendSimpleCard(activity.text)) {
    const sentCard = await send(
      new MessageActivityInput('Sending a simple Adaptive Card.').addCard('adaptive', createSimpleCard())
    );
    log.info(`Sent simple adaptive card: ${sentCard.id}`);
    return;
  }

  if (shouldRunConcurrentStreams(activity.text)) {
    const matching = stream.create({ placement: 'matchLevel' });
    stream.update('Default stream: preparing a response...');
    matching.update('Match-level child: preparing a response...');

    for (const message of PLACEMENT_STREAM_MESSAGES) {
      await sleep(1000);
      stream.emit(`Default stream: ${message}`);
      matching.emit(`Match-level child: ${message}`);
    }

    await sleep(1000);
    stream.emit(
      new MessageActivityInput(STREAM_FINAL_MESSAGE).addCard('adaptive', createSimpleCard('Default stream card'))
    );
    matching.emit(
      new MessageActivityInput(STREAM_FINAL_MESSAGE).addCard('adaptive', createSimpleCard('Match-level child card'))
    );
    // Both responses finish before the demo returns; the default would also close automatically on normal return.
    // Created streams require explicit close.
    // Finals are spaced because the service can throttle simultaneous finalization in one conversation.
    try {
      await stream.close();
    } finally {
      await sleep(1000);
      try {
        await matching.close();
      } catch (error) {
        log.error('Failed to close the match-level stream', error);
      }
    }
    return;
  }

  // Created streams have independent placement and require an explicit close.
  if (shouldRunMultiStream(activity.text)) {
    const first = stream.create();
    first.update('Starting stream 1...');
    await sleep(1000);

    for (const message of FIRST_STREAM_MESSAGES) {
      await sleep(500);
      first.emit(message);
    }

    first.emit(
      new MessageActivityInput('Adaptive Card emitted as part of stream 1.').addCard(
        'adaptive',
        createSimpleCard()
      )
    );
    const sentMessage = await first.close();
    if (sentMessage) {
      log.info(`Sent stream 1 final message with adaptive card: ${sentMessage.id}`);
    }
    await sleep(2000);

    const second = stream.create({ placement: 'matchLevel' });
    second.update('Starting stream 2...');
    await sleep(1000);

    for (const message of SECOND_STREAM_MESSAGES) {
      await sleep(500);
      second.emit(message);
    }
    await second.close();
    return;
  }

  if (shouldRunExtendedMarkdown(activity.text)) {
    stream.update('Starting the *extended* markdown stream...', 'markdown');
    await sleep(1000);

    for (const message of EXTENDED_MARKDOWN_MESSAGES) {
      await sleep(500);
      stream.emit(new MessageActivityInput(message).withTextFormat('extendedmarkdown'));
    }
    return;
  }

  // Default single-stream demo with suggested actions on the final message.
  stream.update('Stream starting...');
  await sleep(1000);

  for (const message of STREAM_MESSAGES) {
    await sleep(Math.random() * 1000);
    stream.emit(message);
  }

  stream.emit(
    new MessageActivityInput().addCard('adaptive', createSimpleCard()).withSuggestedActions({
      to: [activity.from.id],
      actions: [
        { type: 'imBack', title: 'Run again', value: 'Run again' },
        { type: 'imBack', title: 'Show status', value: 'Show status' },
        { type: 'imBack', title: 'Help', value: 'Help' },
      ],
    })
  );
});

app.start().catch((err) => logger.error(err));
