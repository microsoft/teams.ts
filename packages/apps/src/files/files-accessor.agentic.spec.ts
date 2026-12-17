import { Readable } from 'stream';

import {
  Attachment,
  FILE_DOWNLOAD_INFO_CONTENT_TYPE,
  IMessageActivity,
  MessageActivity,
} from '@microsoft/teams.api';
import { Client as HttpClient, ConsoleLogger } from '@microsoft/teams.common';

import { GraphCredential } from './download';
import { FileSharePointTokenError } from './errors';
import { FilesAccessor } from './files-accessor';
import { encodeSharingUrl } from './graph-share';

/**
 * An attachment with a browsable `contentUrl` and no `downloadUrl` anywhere in `content`.
 */
function contentUrlOnlyAttachment(over: Partial<Attachment> = {}): Attachment {
  return {
    contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
    contentUrl: 'https://contoso.sharepoint.com/personal/a/Documents/report.pdf',
    name: 'report.pdf',
    content: { uniqueId: 'odsp-unique-id', fileType: 'pdf' },
    ...over,
  } as Attachment;
}

function activityWith(attachments: Attachment[], conversationType = 'personal'): MessageActivity {
  return MessageActivity.from({
    type: 'message',
    conversation: { conversationType },
    attachments,
  } as unknown as IMessageActivity);
}

const appCredential: GraphCredential = { actor: 'app', token: async () => 'app-token' };
const agenticCredential: GraphCredential = { actor: 'agenticUser', token: async () => 'agent-token' };

describe('FilesAccessor on a bot turn', () => {
  const log = new ConsoleLogger('FilesAccessor.agentic.spec');

  // With no Graph credential, as on any turn that isn't an agentic user's, it reads like a bot.
  it.each([
    ['an app credential', appCredential],
    ['no credential', undefined],
  ] as [string, GraphCredential | undefined][])(
    'skips a file with only a contentUrl in every scope, with %s',
    async (_, credential) => {
      for (const scope of ['personal', 'groupChat', 'channel']) {
        const accessor = new FilesAccessor(activityWith([contentUrlOnlyAttachment()], scope), log, undefined, credential);

        expect(await accessor.list()).toHaveLength(0);
      }
    }
  );

  it('still surfaces a downloadUrl attachment outside personal scope', async () => {
    // `list()` surfaces a `downloadUrl` outside `personal`, and `download()` throws the scope error. This pins a defensive path.
    const attachment = contentUrlOnlyAttachment({
      content: { downloadUrl: 'https://download.example/r.pdf', fileType: 'pdf' },
    });

    const files = await new FilesAccessor(activityWith([attachment], 'groupChat'), log).list();

    expect(files).toHaveLength(1);
  });

  it('skips an attachment with neither URL', async () => {
    const attachment = contentUrlOnlyAttachment({ contentUrl: undefined, content: { fileType: 'pdf' } });

    const files = await new FilesAccessor(activityWith([attachment]), log).list();

    expect(files).toHaveLength(0);
  });

  it('skips an attachment with no name', async () => {
    const attachment = contentUrlOnlyAttachment({ name: undefined, content: { downloadUrl: 'https://download.example/r.pdf' } });

    expect(await new FilesAccessor(activityWith([attachment]), log).list()).toHaveLength(0);
  });

  it('does not drop the rest of the list when one entry is unusable', async () => {
    const files = await new FilesAccessor(
      activityWith([
        contentUrlOnlyAttachment({ contentUrl: undefined, content: {} }),
        contentUrlOnlyAttachment({ content: { downloadUrl: 'https://download.example/r.pdf' } }),
      ]),
      log
    ).list();

    expect(files).toHaveLength(1);
  });

  it('keeps the downloadUrl when a metadata field is wrong-typed', async () => {
    // `uniqueId` and `fileType` are metadata. Rejecting the whole `content` over one of them would drop the `downloadUrl` beside it, and the file would no longer be listed.
    const wrongTypedMetadata = contentUrlOnlyAttachment({
      content: { downloadUrl: 'https://download.example/r.pdf', uniqueId: 42, fileType: 7 },
    } as unknown as Partial<Attachment>);

    const files = await new FilesAccessor(activityWith([wrongTypedMetadata]), log).list();

    expect(files).toHaveLength(1);
    // Dropped one at a time rather than taken at face value.
    expect(files[0].uniqueId).toBeUndefined();
    expect(files[0].extension).toBeUndefined();
  });

  it('drops only the wrong-typed field, keeping the valid metadata beside it', async () => {
    const partiallyWrongTyped = contentUrlOnlyAttachment({
      content: { downloadUrl: 'https://download.example/r.pdf', uniqueId: 'odsp-unique-id', fileType: 7 },
    } as unknown as Partial<Attachment>);

    const files = await new FilesAccessor(activityWith([partiallyWrongTyped]), log).list();

    expect(files).toHaveLength(1);
    expect(files[0].uniqueId).toBe('odsp-unique-id');
    expect(files[0].extension).toBeUndefined();
  });

  it('skips a file whose downloadUrl is wrong-typed', async () => {
    const wrongTypedDownloadUrl = contentUrlOnlyAttachment({
      content: { downloadUrl: 42, uniqueId: 'odsp-unique-id', fileType: 'pdf' },
    } as unknown as Partial<Attachment>);

    expect(await new FilesAccessor(activityWith([wrongTypedDownloadUrl]), log).list()).toHaveLength(0);
  });
});

/** A pre-authorized URL, because a bot turn with no SharePoint token sends only those. */
const DOWNLOAD_URL = 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1&tempauth=not-a-real-tempauth';

/** Records the URL of every request, so which route `download()` took is observable. */
function recordingClient() {
  const urls: string[] = [];
  const client = {
    get: async (url: string) => {
      urls.push(url);
      return {
        status: 200,
        statusText: 'OK',
        data: Readable.from([Buffer.from('bytes')]),
        headers: { 'content-type': 'application/pdf' },
      };
    },
  } as unknown as HttpClient;

  return { client, urls };
}

/** A sharing link on another host than the attachment's `contentUrl`. */
const LINK = 'https://contoso-my.sharepoint.com/:b:/g/personal/a/EaBcDeF?e=xYz12';
const CONTENT_URL = 'https://contoso.sharepoint.com/personal/a/Documents/report.pdf';

/** An attachment carrying both a `downloadUrl` and a `contentUrl`. */
function attachmentWithDownloadUrl(over: Partial<Attachment> = {}): Attachment {
  return contentUrlOnlyAttachment({
    content: { downloadUrl: DOWNLOAD_URL, uniqueId: 'odsp-unique-id', fileType: 'pdf' },
    ...over,
  });
}

describe('FilesAccessor on an agentic user\'s turn', () => {
  // An agentic user's turn reads through Graph, so `list()` follows the Graph route.
  const log = new ConsoleLogger('FilesAccessor.agentic.spec');

  it.each(['personal', 'groupChat', 'channel'])('lists it in %s, and download() reads it through Graph', async (scope) => {
    const { client, urls } = recordingClient();
    const withLink = attachmentWithDownloadUrl({ content: { downloadUrl: LINK, uniqueId: 'odsp-unique-id', fileType: 'pdf' } } as Partial<Attachment>);
    const accessor = new FilesAccessor(activityWith([withLink], scope), log, client, agenticCredential);

    const files = await accessor.list();
    expect(files).toHaveLength(1);

    await files[0].download();
    expect(urls).toEqual([`https://graph.microsoft.com/v1.0/shares/${encodeSharingUrl(LINK)}/driveItem/content`]);
  });

  it.each([
    ['an empty value', '', CONTENT_URL],
    ['whitespace', '   ', CONTENT_URL],
    ['tabs and newlines', '\t\n', CONTENT_URL],
    ['http', 'http://contoso-my.sharepoint.com/:b:/g/x', CONTENT_URL],
    ['a relative URL', '/relative', CONTENT_URL],
    ['a link padded with spaces', `  ${LINK}  `, LINK],
    ['an uppercase scheme', LINK.replace('https', 'HTTPS'), LINK.replace('https', 'HTTPS')],
    ['a bare scheme', 'https://', 'https://'],
    ['a link padded with a non-breaking space', `\u00a0${LINK}`, CONTENT_URL],
  ])('reads the right address when downloadUrl is %s', async (_, downloadUrl, expectedSharingUrl) => {
    const { client, urls } = recordingClient();
    const attachment = contentUrlOnlyAttachment({ content: { downloadUrl, uniqueId: 'odsp-unique-id', fileType: 'pdf' } } as Partial<Attachment>);
    const [file] = await new FilesAccessor(activityWith([attachment]), log, client, agenticCredential).list();

    await file.download();

    expect(urls).toEqual([`https://graph.microsoft.com/v1.0/shares/${encodeSharingUrl(expectedSharingUrl)}/driveItem/content`]);
  });

  it.each(['personal', 'groupChat', 'channel'])('lists a file with only a contentUrl in %s', async (scope) => {
    const accessor = new FilesAccessor(activityWith([contentUrlOnlyAttachment()], scope), log, undefined, agenticCredential);
    const files = await accessor.list();

    expect(files).toHaveLength(1);
    expect(files[0].scope).toBe(scope);
    expect(files[0].contentUrl).toBe('https://contoso.sharepoint.com/personal/a/Documents/report.pdf');
  });

  it('skips a file with no contentUrl', async () => {
    for (const scope of ['personal', 'groupChat', 'channel']) {
      const attachment = attachmentWithDownloadUrl({ contentUrl: undefined });
      const accessor = new FilesAccessor(activityWith([attachment], scope), log, undefined, agenticCredential);

      expect(await accessor.list()).toHaveLength(0);
    }
  });

  it('lists a file with a contentUrl even when another content field is wrong-typed', async () => {
    const attachment = contentUrlOnlyAttachment({
      content: { downloadUrl: 42, uniqueId: 'odsp-unique-id', fileType: 'pdf' },
    } as unknown as Partial<Attachment>);
    const accessor = new FilesAccessor(activityWith([attachment], 'groupChat'), log, undefined, agenticCredential);

    expect(await accessor.list()).toHaveLength(1);
  });

  it('skips content that failed to parse', async () => {
    const attachment = contentUrlOnlyAttachment({ content: 'not-an-object' });
    const accessor = new FilesAccessor(activityWith([attachment]), log, undefined, agenticCredential);

    expect(await accessor.list()).toHaveLength(0);
  });

  it('skips a scope it does not recognize', async () => {
    const accessor = new FilesAccessor(activityWith([attachmentWithDownloadUrl()], 'meeting'), log, undefined, agenticCredential);

    expect(await accessor.list()).toHaveLength(0);
  });
});

describe('FilesAccessor on a bot turn, reading a file', () => {
  const log = new ConsoleLogger('FilesAccessor.agentic.spec');

  it('lists a personal file, and download() reads it from the downloadUrl', async () => {
    const { client, urls } = recordingClient();
    const accessor = new FilesAccessor(activityWith([attachmentWithDownloadUrl()]), log, client, appCredential);

    const files = await accessor.list();
    expect(files).toHaveLength(1);

    await files[0].download();
    expect(urls).toEqual([DOWNLOAD_URL]);
  });

  it('still lists a file with only a downloadUrl', async () => {
    const attachment = attachmentWithDownloadUrl({ contentUrl: undefined });

    expect(await new FilesAccessor(activityWith([attachment]), log, undefined, appCredential).list()).toHaveLength(1);
  });
});

describe('FilesAccessor when the recipient is agentic but not an agentic user', () => {
  // Only an agentic user reads through Graph. An agentic app instance, or a recipient with only other agentic IDs, gets no Graph credential, so its turn reads files as any turn with no Graph credential does.
  const log = new ConsoleLogger('FilesAccessor.agentic.spec');

  it('lists a personal file, and download() reads it from the downloadUrl, not through Graph', async () => {
    const { client, urls } = recordingClient();
    const accessor = new FilesAccessor(activityWith([attachmentWithDownloadUrl()]), log, client, undefined);

    const files = await accessor.list();
    expect(files).toHaveLength(1);

    await files[0].download();
    expect(urls).toEqual([DOWNLOAD_URL]);
  });
});

describe('FilesAccessor with no SharePoint credential, for a download URL that isn\'t pre-authorized', () => {
  const log = new ConsoleLogger('FilesAccessor.agentic.spec');
  const attachment = attachmentWithDownloadUrl({
    content: { downloadUrl: 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1', fileType: 'pdf' },
  });

  // The accessor reads whether the turn is from Teams and whether the recipient is agentic from the activity.
  it.each<[string, string, object, string, string]>([
    [
      'a bot on a Teams turn',
      'msteams',
      { id: 'bot', name: 'bot', role: 'bot' },
      'noCredential',
      'cannot download file: no SharePoint credential was passed',
    ],
    [
      'an agentic recipient with no agentic app ID',
      'msteams',
      { id: 'recipient', name: 'recipient', agenticAppBlueprintId: 'blueprint-id' },
      'unexpectedActivity',
      'cannot download file: unexpected activity: agentic recipient has no agentic app ID',
    ],
    [
      'a turn that isn\'t from Teams',
      'webchat',
      { id: 'bot', name: 'bot', role: 'bot' },
      'unexpectedActivity',
      'cannot download file: unexpected activity: not from Teams',
    ],
  ])('stops without a request for %s', async (_case, channelId, recipient, reason, message) => {
    const { client, urls } = recordingClient();
    const activity = activityWith([attachment]);
    activity.channelId = channelId as typeof activity.channelId;
    activity.recipient = recipient as typeof activity.recipient;

    const [file] = await new FilesAccessor(activity, log, client).list();
    const error = await file.download().catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileSharePointTokenError);
    expect(error).toMatchObject({ reason, message });
    expect(urls).toEqual([]);
  });
});
