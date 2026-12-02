/**
 * Integration test for getting a real SharePoint token from a certificate or a federated identity credential.
 *
 * It checks that, with one of those configured, the credential the download helper uses gets a token for the
 * SharePoint host in the configured tenant. It gets the token the way the app does for a download URL on that host, through the app's token manager and
 * the SharePoint credential the app selects for a bot turn. It reads the token's claims here rather than with the
 * SDK's code, and never prints the token.
 *
 * It needs a SharePoint host and a certificate or federated identity credential, and is skipped without them. The agentic
 * app instance's test needs a SharePoint host, a client secret and `TEST_AGENTIC_APP_INSTANCE_ID` instead, and checks the
 * token is issued to the agentic app instance rather than the bot.
 */
import { cloudFromName } from '@microsoft/teams.api';
import { ConsoleLogger } from '@microsoft/teams.common';

// `selectSharePointCredential` and `TokenManager` aren't exported from the package, so they come from its build
// output. Build `packages/apps` before running this.
import { selectSharePointCredential } from '@microsoft/teams.apps/dist/files-credential';
import { TokenManager } from '@microsoft/teams.apps/dist/token-manager';

// The SharePoint host to get a token for, such as `https://contoso.sharepoint.com`.
const sharePointRoot = process.env['TEST_SHAREPOINT_ROOT'];

// The app registration and tenant, under the names `fixture.ts` uses. A client secret is optional, because the token
// manager never uses one for SharePoint.
const clientId = process.env['AZURE_CLIENT_ID'];
const clientSecret = process.env['AZURE_CLIENT_SECRET'];
const tenantId = process.env['AZURE_TENANT_ID'];

// The certificate or federated identity credential, under the names the app reads itself. For a federated identity
// credential, `MANAGED_IDENTITY_CLIENT_ID` names the managed identity the app registration trusts. The token manager
// reads these, with `CLIENT_CERTIFICATE_PASSWORD` and `SEND_X5C`, from the environment.
const hasCertificateOrFederatedIdentity = Boolean(
  process.env['CLIENT_CERTIFICATE_PATH'] ||
    process.env['CLIENT_CERTIFICATE_BASE64'] ||
    process.env['MANAGED_IDENTITY_CLIENT_ID']
);

const configured = Boolean(sharePointRoot && clientId && tenantId && hasCertificateOrFederatedIdentity);
const describeIfConfigured = configured ? describe : describe.skip;

// SharePoint Online's app ID. The download helper sends a token when this is its audience, or the SharePoint host it
// was requested for.
const SHAREPOINT_APP_ID = '00000003-0000-0ff1-ce00-000000000000';

/** A token's claims. Read here rather than with the SDK's code, so the check doesn't depend on the code under test. */
function claimsOf(token: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
  } catch {
    // Not the parser's message, which can quote the token.
    throw new Error('the SharePoint token isn\'t a JWT');
  }
}

describeIfConfigured('Files SharePoint token', () => {
  it('gets a SharePoint token from a certificate or federated identity credential', async () => {
    const origin = new URL(sharePointRoot!).origin;
    const cloud = process.env['CLOUD'];

    // Built as the app builds it, so it reads the certificate or federated identity credential from the environment.
    const tokens = new TokenManager(
      { clientId, clientSecret, tenantId, cloud: cloud ? cloudFromName(cloud) : undefined },
      new ConsoleLogger('files.sharepoint-token.test', { level: 'error' })
    );

    // A client secret's token is never sent to SharePoint, so the token manager must have picked something else.
    expect(['certificate', 'federated_identity', 'managed_identity']).toContain(tokens.sharePointCredentialKind);

    // The credential the app gives the download helper on a bot turn, and the call the helper makes for a download URL
    // on this host.
    const credential = selectSharePointCredential({
      channelId: 'msteams',
      tenantId,
      credentialKind: tokens.sharePointCredentialKind,
      getSharePointToken: (scope, tenant) => tokens.getSharePointToken(scope, tenant),
      getAgenticSharePointToken: (scope, agenticAppId, tenant) => tokens.getAgenticAppToken(scope, agenticAppId, tenant),
    });
    const token = await credential!.token(`${origin}/.default`, tenantId!);

    expect(token).toBeTruthy();

    const claims = claimsOf(token!);
    // The audiences the download helper accepts for this host: SharePoint's app ID, alone or followed by `/`, or the
    // host that was requested.
    const audience = String(claims.aud ?? '').toLowerCase();
    expect(
      audience === SHAREPOINT_APP_ID ||
        audience.startsWith(`${SHAREPOINT_APP_ID}/`) ||
        audience.replace(/\/$/, '') === origin.toLowerCase()
    ).toBe(true);
    expect(claims.tid).toBe(tenantId);
  });
});

// An agentic app instance's ID. Its token is requested with the app's credentials, through the agentic
// app token exchange.
const agenticAppId = process.env['TEST_AGENTIC_APP_INSTANCE_ID'];
const agenticAppInstanceConfigured = Boolean(sharePointRoot && clientId && clientSecret && tenantId && agenticAppId);
const describeIfAgenticAppInstance = agenticAppInstanceConfigured ? describe : describe.skip;

describeIfAgenticAppInstance('Files SharePoint token for an agentic app instance', () => {
  it('gets the agentic app instance\'s own SharePoint token, not the bot\'s', async () => {
    const origin = new URL(sharePointRoot!).origin;
    const cloud = process.env['CLOUD'];

    const tokens = new TokenManager(
      { clientId, clientSecret, tenantId, cloud: cloud ? cloudFromName(cloud) : undefined },
      new ConsoleLogger('files.sharepoint-token.test', { level: 'error' })
    );

    const getSharePointToken = jest.fn((scope: string, tenant: string) => tokens.getSharePointToken(scope, tenant));

    // The credential the app gives the download helper on an agentic app instance's turn.
    const credential = selectSharePointCredential({
      channelId: 'msteams',
      recipient: { role: 'agenticAppInstance', agenticAppId, agenticAppBlueprintId: clientId },
      tenantId,
      credentialKind: tokens.sharePointCredentialKind,
      getSharePointToken,
      getAgenticSharePointToken: (scope, id, tenant) => tokens.getAgenticAppToken(scope, id, tenant),
    });
    expect(credential?.kind).toBe('agentic_app');

    const token = await credential!.token(`${origin}/.default`, tenantId!);

    expect(token).toBeTruthy();
    expect(getSharePointToken).not.toHaveBeenCalled();

    const claims = claimsOf(token!);
    const audience = String(claims.aud ?? '').toLowerCase();
    expect(
      audience === SHAREPOINT_APP_ID ||
        audience.startsWith(`${SHAREPOINT_APP_ID}/`) ||
        audience.replace(/\/$/, '') === origin.toLowerCase()
    ).toBe(true);
    expect(claims.tid).toBe(tenantId);
    // Issued to the agentic app instance, not the bot.
    expect(claims.appid ?? claims.azp).toBe(agenticAppId);
  });
});
