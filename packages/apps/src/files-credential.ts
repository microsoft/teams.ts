import { AgenticIdentity, IToken } from '@microsoft/teams.api';
import { Token } from '@microsoft/teams.common';

import { BotApiCredential, GraphCredential } from './files/download';
import { FileActor } from './files/errors';

/** Whether the recipient is an agentic user's: it has an agentic user ID, or its role is `agenticUser`. */
export function isAgenticUserRecipient(recipient?: { agenticUserId?: string; role?: string }): boolean {
  return Boolean(recipient?.agenticUserId) || recipient?.role?.toLowerCase() === 'agenticuser';
}

/**
 * Choose which identity reads a file's bytes, for the current inbound activity.
 *
 * An Agentic User reads as itself, never the app token: an app-only token sees what the app may read tenant-wide, a different set from what was shared with the agent, so it would 403 on exactly the files the agent was given.
 *
 * The token is resolved lazily, so a turn that never touches files never acquires one.
 */
export function selectFilesCredential(options: {
  agenticIdentity?: AgenticIdentity;
  /** The activity's recipient. Whether it is an agentic user's is read by {@link isAgenticUserRecipient}. */
  recipient?: { agenticAppId?: string; agenticUserId?: string; agenticAppBlueprintId?: string; role?: string; tenantId?: string };
  tenantId?: string;
  /** Graph host root derived from the cloud environment, e.g. `https://graph.microsoft.com`. */
  graphBaseUrlRoot?: string;
  getAppGraphToken: (tenantId?: string) => Promise<IToken | null>;
  getAgenticGraphToken: (identity: AgenticIdentity, tenantId?: string) => Promise<IToken | null>;
}): GraphCredential {
  const { agenticIdentity, recipient, tenantId, graphBaseUrlRoot, getAppGraphToken, getAgenticGraphToken } = options;

  // Only the actor and how its token is fetched vary. Building the rest here means a new actor is one arm rather than a third copy of the whole credential, and cannot silently omit the host root.
  const as = (actor: FileActor, token: () => Promise<string | undefined>): GraphCredential => ({
    actor,
    token,
    baseUrlRoot: graphBaseUrlRoot,
  });

  if (isAgenticUserRecipient(recipient ?? { agenticUserId: agenticIdentity?.agenticUserId ?? undefined })) {
    const agenticAppId = recipient?.agenticAppId ?? agenticIdentity?.agenticAppId;
    const agenticUserId = recipient?.agenticUserId ?? agenticIdentity?.agenticUserId;
    const missing = [agenticAppId ? undefined : 'agentic app ID', agenticUserId ? undefined : 'agentic user ID'].filter(
      (name): name is string => name !== undefined
    );

    // A credential with no token keeps the read as the agentic user, where it fails before any request.
    if (missing.length > 0) {
      return {
        ...as('agenticUser', async () => {
          throw new Error(`agentic user recipient has no ${missing.join(' or ')}`);
        }),
        agenticAppInstance: false,
      };
    }

    // The token needs only the agentic app ID, agentic user ID and tenant, so a recipient with no blueprint ID still reads as the agentic user.
    const agenticUser: AgenticIdentity = agenticIdentity ?? {
      agenticAppBlueprintId: recipient?.agenticAppBlueprintId ?? '',
      agenticAppId,
      agenticUserId,
      tenantId: recipient?.tenantId,
    };

    // The activity's tenant is passed alongside the identity: `AgenticIdentity.tenantId` is optional, and without this the acquisition would fall back to the app's *configured* tenant, which for a multi-tenant app is not necessarily the tenant this activity arrived from.
    return {
      ...as('agenticUser', async () => (await getAgenticGraphToken(agenticUser, tenantId))?.toString()),
      agenticAppInstance: false,
    };
  }

  if (agenticIdentity) {
    return {
      ...as('agenticUser', async () => (await getAgenticGraphToken(agenticIdentity, tenantId))?.toString()),
      agenticAppInstance: true,
    };
  }

  // `tenantId` is passed through unresolved: `getAppGraphToken` resolves activity tenant, then the bot's configured
  // tenant, then `common`. Defaulting here short-circuits that chain and gives a single-tenant bot a `common` token
  // on this path only.
  return as('app', async () => (await getAppGraphToken(tenantId))?.toString());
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
