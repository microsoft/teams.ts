import { AgenticIdentity, IToken } from '@microsoft/teams.api';

import { UnexpectedActivityError } from './files/download';
import { isAgenticUserTurn, selectFilesCredential, selectInlineImageCredential, selectSharePointCredential } from './files-credential';

/** Minimal stand-in for a token; only `toString()` is consumed by the credential. */
function token(value: string): IToken {
  return { toString: () => value } as unknown as IToken;
}

const AGENTIC: AgenticIdentity = {
  agenticAppBlueprintId: 'blueprint-1',
  agenticAppId: 'agentic-app-1',
  agenticUserId: 'agentic-user-1',
  tenantId: 'tenant-1',
};

/** An agentic user's recipient, with no blueprint ID. */
const AGENTIC_USER = { role: 'agenticUser', agenticAppId: 'agentic-app-1', agenticUserId: 'agentic-user-1', tenantId: 'tenant-1' };

/** The identity built from {@link AGENTIC_USER}. */
const AGENTIC_USER_IDENTITY: AgenticIdentity = {
  agenticAppBlueprintId: '',
  agenticAppId: 'agentic-app-1',
  agenticUserId: 'agentic-user-1',
  tenantId: 'tenant-1',
};

describe('selectFilesCredential', () => {
  it('builds none on a turn that is not an agentic user\'s', () => {
    // Such a turn reads files from their `downloadUrl`, so it needs no Graph token.
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    expect(selectFilesCredential({ tenantId: 'tenant-1', recipient: { role: 'bot' }, getAgenticGraphToken })).toBeUndefined();
    expect(selectFilesCredential({ tenantId: 'tenant-1', getAgenticGraphToken })).toBeUndefined();
    expect(getAgenticGraphToken).not.toHaveBeenCalled();
  });

  it('reads as the agentic user on an agentic user\'s turn whose recipient has no blueprint ID', async () => {
    // The seam every other file test assumes. Supplying a credential directly, as those tests do, would leave them all passing even if this branch were inverted, and the resulting failure would look like a consent problem rather than a wrong-identity problem.
    const credential = selectFilesCredential({
      recipient: AGENTIC_USER,
      tenantId: 'tenant-1',
      getAgenticGraphToken: async () => token('agentic-token'),
    })!;

    expect(credential.actor).toBe('agenticUser');
    expect(await credential.token()).toBe('agentic-token');
  });

  it.each<[string, AgenticIdentity]>([
    ['an agentic app instance with no user', { agenticAppBlueprintId: 'blueprint-1', agenticAppId: 'agentic-app-1' }],
    ['a blueprint alone', { agenticAppBlueprintId: 'blueprint-1' }],
    ['empty IDs', { agenticAppBlueprintId: 'blueprint-1', agenticAppId: '', agenticUserId: '' }],
    ['null IDs', { agenticAppBlueprintId: 'blueprint-1', agenticAppId: 'agentic-app-1', agenticUserId: null }],
  ])('builds none when the recipient is not an agentic user, even with agentic IDs: %s', (_, agenticIdentity) => {
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    expect(
      selectFilesCredential({ agenticIdentity, recipient: { role: 'bot' }, tenantId: 'tenant-1', getAgenticGraphToken })
    ).toBeUndefined();
    expect(getAgenticGraphToken).not.toHaveBeenCalled();
  });

  it.each<[string, { agenticAppId?: string; agenticUserId?: string }, string]>([
    ['no agentic app ID', { agenticUserId: 'agentic-user-1' }, 'no agentic app ID'],
    ['no agentic user ID', { agenticAppId: 'agentic-app-1' }, 'no agentic user ID'],
    ['neither ID', {}, 'no agentic app ID or agentic user ID'],
    ['empty IDs', { agenticAppId: '', agenticUserId: '' }, 'no agentic app ID or agentic user ID'],
  ])('reads as the agentic user, with no token, on an agentic user\'s turn whose recipient has %s', async (_, ids, missing) => {
    // No credential would let the files code read the turn as a bot's. An agentic user credential that cannot produce a token keeps the read as the agentic user, where it fails before any request.
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    const credential = selectFilesCredential({
      recipient: { role: 'agenticUser', ...ids },
      tenantId: 'tenant-1',
      getAgenticGraphToken,
    });

    expect(credential?.actor).toBe('agenticUser');
    await expect(credential!.token()).rejects.toBeInstanceOf(UnexpectedActivityError);
    await expect(credential!.token()).rejects.toThrow(new UnexpectedActivityError(`agentic user recipient has ${missing}`));
    expect(getAgenticGraphToken).not.toHaveBeenCalled();
  });

  it('passes the agentic identity through unchanged', async () => {
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    await selectFilesCredential({
      agenticIdentity: AGENTIC,
      recipient: { ...AGENTIC_USER, agenticAppBlueprintId: 'blueprint-1' },
      getAgenticGraphToken,
    })!.token();

    expect(getAgenticGraphToken).toHaveBeenCalledWith(AGENTIC, undefined);
  });

  it('builds the identity from the recipient\'s IDs when it has no blueprint ID', async () => {
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    await selectFilesCredential({
      recipient: AGENTIC_USER,
      getAgenticGraphToken,
    })!.token();

    expect(getAgenticGraphToken).toHaveBeenCalledWith(AGENTIC_USER_IDENTITY, undefined);
  });

  it('resolves the agentic token against the activity tenant', async () => {
    // The identity's `tenantId` is optional, and acquisition falls back to the app's *configured* tenant. Without the activity tenant, a multi-tenant app can ask for a token in the wrong tenant, so this pins that it is handed over.
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    await selectFilesCredential({
      recipient: AGENTIC_USER,
      tenantId: 'tenant-42',
      getAgenticGraphToken,
    })!.token();

    expect(getAgenticGraphToken).toHaveBeenCalledWith(AGENTIC_USER_IDENTITY, 'tenant-42');
  });

  it('carries the Graph host root alongside the token', async () => {
    // Keeping the token and its destination on one object removes the failure mode where a new code path wires one through and forgets the other.
    const credential = selectFilesCredential({
      recipient: AGENTIC_USER,
      graphBaseUrlRoot: 'https://graph.microsoft.us',
      getAgenticGraphToken: async () => token('agentic-token'),
    });

    expect(credential?.baseUrlRoot).toBe('https://graph.microsoft.us');
  });

  it('leaves the host root unset when the cloud supplies none, so the public default applies', async () => {
    const credential = selectFilesCredential({
      recipient: AGENTIC_USER,
      getAgenticGraphToken: async () => null,
    })!;

    expect(credential.baseUrlRoot).toBeUndefined();
  });

  it('acquires no token until one is asked for', async () => {
    // A turn that never touches files should never pay for a token.
    const getAgenticGraphToken = jest.fn(async () => token('agentic-token'));

    selectFilesCredential({ recipient: AGENTIC_USER, getAgenticGraphToken });

    expect(getAgenticGraphToken).not.toHaveBeenCalled();
  });

  it('reports no token rather than throwing when none is acquired', async () => {
    // Surfaces downstream as a typed `FileCredentialError` before any HTTP call is made.
    const credential = selectFilesCredential({
      recipient: AGENTIC_USER,
      getAgenticGraphToken: async () => null,
    })!;

    expect(await credential.token()).toBeUndefined();
  });
});

describe('isAgenticUserTurn', () => {
  it.each(['agenticUser', 'AgenticUser', 'AGENTICUSER'])('is true for the role %s alone', (role) => {
    expect(isAgenticUserTurn({ role })).toBe(true);
  });

  it('is true for an agentic user ID alone, so the role is not required', () => {
    expect(isAgenticUserTurn({ agenticUserId: 'agentic-user-1' })).toBe(true);
  });

  it('is true for both', () => {
    expect(isAgenticUserTurn({ agenticUserId: 'agentic-user-1', role: 'agenticUser' })).toBe(true);
  });

  it('is false for neither', () => {
    expect(isAgenticUserTurn(undefined)).toBe(false);
    expect(isAgenticUserTurn({})).toBe(false);
    expect(isAgenticUserTurn({ role: 'bot' })).toBe(false);
  });

  it('is false for an agentic app instance with no user', () => {
    expect(isAgenticUserTurn({ role: 'agenticAppInstance' })).toBe(false);
  });

  it('is false for an empty agentic user ID', () => {
    expect(isAgenticUserTurn({ agenticUserId: '', role: 'bot' })).toBe(false);
  });
});

describe('selectSharePointCredential', () => {
  function getters() {
    return {
      getSharePointToken: jest.fn(async () => token('sp-token')),
      getAgenticSharePointToken: jest.fn(async () => token('agentic-sp-token')),
    };
  }

  it.each([
    ['an agentic user\'s turn', { agenticAppId: 'agentic-app-1', agenticUserId: 'agentic-user-1', agenticAppBlueprintId: 'blueprint-1' }],
    ['the agenticUser role alone', { role: 'agenticUser' }],
    ['the agenticAppInstance role with no agentic app ID', { role: 'agenticAppInstance' }],
    ['a blueprint ID alone', { agenticAppBlueprintId: 'blueprint-1' }],
  ])('builds none for %s, so no identity\'s token is sent on another\'s behalf', (_case, recipient) => {
    const { getSharePointToken, getAgenticSharePointToken } = getters();

    expect(selectSharePointCredential({ channelId: 'msteams', recipient, tenantId: 'tenant-1', getSharePointToken, getAgenticSharePointToken })).toBeUndefined();
    expect(getSharePointToken).not.toHaveBeenCalled();
    expect(getAgenticSharePointToken).not.toHaveBeenCalled();
  });

  it.each([
    ['an agentic app ID alone', { agenticAppId: 'agentic-app-1' }],
    ['an agentic app ID and a blueprint ID', { agenticAppId: 'agentic-app-1', agenticAppBlueprintId: 'blueprint-1', role: 'agenticAppInstance' }],
  ])('sends the agentic app instance\'s own token, never the bot\'s, for %s', async (_case, recipient) => {
    const { getSharePointToken, getAgenticSharePointToken } = getters();

    const credential = selectSharePointCredential({ channelId: 'msteams', recipient, tenantId: 'tenant-42', getSharePointToken, getAgenticSharePointToken });

    expect(credential?.conversationTenantId).toBe('tenant-42');
    expect(credential?.kind).toBe('agentic_app');
    expect(getAgenticSharePointToken).not.toHaveBeenCalled();
    expect(await credential?.token('https://contoso.sharepoint.com/.default', 'file-tenant')).toBe('agentic-sp-token');
    expect(getAgenticSharePointToken).toHaveBeenCalledWith('https://contoso.sharepoint.com/.default', 'agentic-app-1', 'file-tenant');
    expect(getSharePointToken).not.toHaveBeenCalled();
  });

  it('reports no token when the agentic app instance has none', async () => {
    const credential = selectSharePointCredential({
      channelId: 'msteams',
      recipient: { agenticAppId: 'agentic-app-1' },
      getSharePointToken: async () => token('sp-token'),
      getAgenticSharePointToken: async () => null,
    });

    expect(await credential?.token('https://contoso.sharepoint.com/.default', 'tenant-1')).toBeUndefined();
  });

  it.each([['webchat'], ['directline'], ['msteamsx'], [''], [undefined]])(
    'builds none off Teams, on channel %p, because the sender controls the attachment',
    (channelId) => {
      const { getSharePointToken, getAgenticSharePointToken } = getters();

      expect(selectSharePointCredential({ channelId, tenantId: 'tenant-1', getSharePointToken, getAgenticSharePointToken })).toBeUndefined();
      expect(selectSharePointCredential({ channelId, recipient: { agenticAppId: 'agentic-app-1' }, tenantId: 'tenant-1', getSharePointToken, getAgenticSharePointToken })).toBeUndefined();
      expect(getSharePointToken).not.toHaveBeenCalled();
      expect(getAgenticSharePointToken).not.toHaveBeenCalled();
    }
  );

  it('builds one on a Teams sub-channel', () => {
    const credential = selectSharePointCredential({ channelId: 'msteams:COPILOT', tenantId: 'tenant-1', ...getters() });

    expect(credential).toBeDefined();
  });

  it('carries the conversation tenant and acquires the SharePoint token for the scope and tenant it is asked for, only when asked', async () => {
    const { getSharePointToken, getAgenticSharePointToken } = getters();

    const credential = selectSharePointCredential({ channelId: 'msteams', recipient: { role: 'bot' }, tenantId: 'tenant-42', getSharePointToken, getAgenticSharePointToken });

    expect(credential?.conversationTenantId).toBe('tenant-42');
    expect(getSharePointToken).not.toHaveBeenCalled();
    expect(await credential?.token('https://contoso.sharepoint.com/.default', 'file-tenant')).toBe('sp-token');
    expect(getSharePointToken).toHaveBeenCalledWith('https://contoso.sharepoint.com/.default', 'file-tenant');
    expect(getAgenticSharePointToken).not.toHaveBeenCalled();
  });

  it('reports no token when the app has none', async () => {
    const credential = selectSharePointCredential({ channelId: 'msteams', getSharePointToken: async () => null, getAgenticSharePointToken: async () => null });

    expect(await credential?.token('https://contoso.sharepoint.com/.default', 'tenant-1')).toBeUndefined();
  });
});

describe('selectInlineImageCredential', () => {
  it('reads as the app when there is no agentic identity, and as the agentic user when there is', () => {
    expect(selectInlineImageCredential({ getToken: () => 'bot-token' }).actor).toBe('app');
    expect(selectInlineImageCredential({ agenticIdentity: AGENTIC, getToken: () => 'bot-token' }).actor).toBe('agenticUser');
  });

  it('resolves a string, a string-like value, and a token factory', async () => {
    const fromString = selectInlineImageCredential({ getToken: () => 'plain' });
    const fromStringLike = selectInlineImageCredential({ getToken: () => ({ toString: () => 'string-like' }) });
    const fromFactory = selectInlineImageCredential({ getToken: () => async () => 'factory' });

    expect(await fromString.token()).toBe('plain');
    expect(await fromStringLike.token()).toBe('string-like');
    expect(await fromFactory.token()).toBe('factory');
  });

  it('reports no token for an absent or blank source', async () => {
    expect(await selectInlineImageCredential({ getToken: () => undefined }).token()).toBeUndefined();
    expect(await selectInlineImageCredential({ getToken: () => async () => '  ' }).token()).toBeUndefined();
  });

  it('carries the service URL it was given as the allowed destination', () => {
    expect(selectInlineImageCredential({ serviceUrl: 'https://smba.trafficmanager.net/amer/', getToken: () => 'bot-token' }).serviceUrl).toBe(
      'https://smba.trafficmanager.net/amer/'
    );
  });

  it('reads the token source at fetch time rather than when built', async () => {
    let current = 'first';
    const credential = selectInlineImageCredential({ getToken: () => current });

    current = 'second';

    expect(await credential.token()).toBe('second');
  });
});
