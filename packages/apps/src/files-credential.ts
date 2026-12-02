import { AgenticIdentity, IToken } from '@microsoft/teams.api';
import { Token } from '@microsoft/teams.common';

import { AppAuthCredentialKind } from './diagnostics/constants';
import { BotApiCredential, GraphCredential, SharePointCredential } from './files/download';
import { FileActor } from './files/errors';

/**
 * Whether the inbound activity is an agentic user's turn: its recipient carries an agentic user ID, or has the role `agenticUser`.
 *
 * Either is enough, so the role is not required. This fails closed: a turn whose role is missing still counts as the agentic user's, rather than being read as the bot's.
 */
export function isAgenticUserTurn(recipient?: { agenticUserId?: string; role?: string }): boolean {
  return Boolean(recipient?.agenticUserId) || recipient?.role?.toLowerCase() === 'agenticuser';
}

/** The inbound activity's recipient, as far as reading files needs it. */
type FilesRecipient = {
  agenticAppId?: string;
  agenticUserId?: string;
  agenticAppBlueprintId?: string;
  role?: string;
  tenantId?: string;
};

/** The IDs an agentic user's Graph token needs that the recipient lacks, named for an error message. */
function missingAgenticUserIds(recipient: FilesRecipient): string[] {
  return [
    recipient.agenticAppId ? undefined : 'agentic app ID',
    recipient.agenticUserId ? undefined : 'agentic user ID',
  ].filter((name): name is string => name !== undefined);
}

/**
 * Choose which identity reads a file's bytes through Graph, for the current inbound activity.
 *
 * On an agentic user's turn, the agentic user reads as itself, never with the app token: an app-only token sees what the app may read tenant-wide, a different set from what was shared with the agent, so it would 403 on exactly the files the agent was given. Its token needs the recipient's agentic app ID and agentic user ID. If either is missing, the credential still reads as the agentic user but has no token, so a file read fails with `FileCredentialError` before any request rather than falling back to another identity.
 *
 * On any other turn there is no Graph credential: files are read from their `downloadUrl`.
 *
 * The token is resolved lazily, so a turn that never touches files never acquires one.
 */
export function selectFilesCredential(options: {
  agenticIdentity?: AgenticIdentity;
  /** The activity's recipient. Whether it is an agentic user is read by {@link isAgenticUserTurn}. */
  recipient?: FilesRecipient;
  tenantId?: string;
  /** Graph host root derived from the cloud environment, e.g. `https://graph.microsoft.com`. */
  graphBaseUrlRoot?: string;
  getAgenticGraphToken: (identity: AgenticIdentity, tenantId?: string) => Promise<IToken | null>;
}): GraphCredential | undefined {
  const { agenticIdentity, recipient, tenantId, graphBaseUrlRoot, getAgenticGraphToken } = options;

  // Only the actor and how its token is fetched vary. Building the rest here means a new actor is one arm rather than a third copy of the whole credential, and cannot silently omit the host root.
  const as = (actor: FileActor, token: () => Promise<string | undefined>): GraphCredential => ({
    actor,
    token,
    baseUrlRoot: graphBaseUrlRoot,
  });

  if (recipient && isAgenticUserTurn(recipient)) {
    const missing = missingAgenticUserIds(recipient);

    // Not `undefined`: with no credential the files code treats the turn as a bot's. A credential with no token keeps the read as the agentic user, where it fails before any request.
    if (missing.length > 0) {
      return as('agenticUser', async () => {
        throw new Error(`the activity is an agentic user's turn but its recipient has no ${missing.join(' or ')}, so no token was requested`);
      });
    }

    // The token needs only the agentic app ID, agentic user ID and tenant, so a recipient with no blueprint ID still reads as the agentic user.
    const agenticUser: AgenticIdentity = agenticIdentity ?? {
      agenticAppBlueprintId: recipient.agenticAppBlueprintId ?? '',
      agenticAppId: recipient.agenticAppId,
      agenticUserId: recipient.agenticUserId,
      tenantId: recipient.tenantId,
    };

    // The activity's tenant is passed alongside the identity: the identity's `tenantId` is optional, and without this the acquisition would fall back to the app's *configured* tenant, which for a multi-tenant app is not necessarily the tenant this activity arrived from.
    return as('agenticUser', async () => (await getAgenticGraphToken(agenticUser, tenantId))?.toString());
  }

  return undefined;
}

/** Whether the turn is from Teams. A Teams sub-channel such as `msteams:COPILOT` counts as Teams. */
export function isTeamsTurn(channelId?: string): boolean {
  return channelId?.split(':', 1)[0] === 'msteams';
}

/** Whether the recipient is an agentic user or has an agentic app ID, agentic user ID or agentic app blueprint ID. */
export function hasAgenticId(recipient?: FilesRecipient): boolean {
  return Boolean(
    isAgenticUserTurn(recipient) ||
      recipient?.agenticAppId ||
      recipient?.agenticUserId ||
      recipient?.agenticAppBlueprintId
  );
}

/**
 * Build the credential that sends the bot's app-only SharePoint token to a personal file's `downloadUrl`, for the current inbound activity.
 *
 * None off Teams, because on any other channel the sender controls the attachment, so the bot's token could be sent to any SharePoint file the bot can read. A Teams sub-channel such as `msteams:COPILOT` counts as Teams.
 *
 * None when it's an agentic user's turn or the recipient has an agentic app ID, agentic user ID or agentic app blueprint ID, so the bot's app token is never sent on an agent's behalf. An agentic user's files are read through Graph as the agentic user.
 *
 * The token is resolved lazily, so a turn that never downloads a file never acquires one.
 */
export function selectSharePointCredential(options: {
  /** The inbound activity's `channelId`. */
  channelId?: string;
  /** The inbound activity's recipient. */
  recipient?: FilesRecipient;
  /** The activity's tenant, used when the attachment carries no `tenantId`. */
  tenantId?: string;
  /** The kind of credential `getSharePointToken` uses, for telemetry. */
  credentialKind?: AppAuthCredentialKind;
  /** Acquires the bot's app-only SharePoint token, never with a client secret. */
  getSharePointToken: (scope: string, tenantId: string) => Promise<IToken | null>;
}): SharePointCredential | undefined {
  const { channelId, recipient, tenantId, credentialKind, getSharePointToken } = options;

  if (!isTeamsTurn(channelId) || hasAgenticId(recipient)) {
    return undefined;
  }

  return {
    conversationTenantId: tenantId,
    kind: credentialKind,
    token: async (scope, tenant) => (await getSharePointToken(scope, tenant))?.toString(),
  };
}

/**
 * Build the credential that reads inline images for the current activity, using the turn's Bot API token.
 *
 * The token is resolved lazily, so a turn that never downloads an inline image never acquires one.
 */
export function selectInlineImageCredential(options: {
  agenticIdentity?: AgenticIdentity;
  /** The activity's `serviceUrl`; the token is only sent to URLs under it. */
  serviceUrl?: string;
  /** Returns the API client's token source: a string, a string-like value, or a factory. */
  getToken: () => Token | undefined;
}): BotApiCredential {
  const { agenticIdentity, serviceUrl, getToken } = options;

  return {
    actor: agenticIdentity ? 'agenticUser' : 'app',
    serviceUrl,
    token: async () => {
      const source = getToken();
      const resolved = typeof source === 'function' ? await source({}) : source;
      const value = resolved?.toString().trim();
      return value ? value : undefined;
    },
  };
}
