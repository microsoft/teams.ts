import { JwtPayload } from 'jsonwebtoken';

import { CloudEnvironment, Credentials, IToken, PUBLIC } from '@microsoft/teams.api';
import { ILogger } from '@microsoft/teams.common';

import { JwtValidator, decodeJwtPayload } from './jwt-validator';

const MAX_ENTRA_VALIDATOR_CACHE_SIZE = 100;
const ENTRA_V1_ISSUER_PREFIX = 'https://sts.windows.net/';
const TENANT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * App ID of the Agent 365 platform.
 */
export const AGENT_365_PLATFORM_APP_ID = '5a807f24-c9de-44ee-a3a7-329e88a00ffc';

/**
 * Derives the JWKS keys URI from an OpenID metadata URL.
 * e.g. "https://login.botframework.com/v1/.well-known/openidconfiguration"
 *   -> "https://login.botframework.com/v1/.well-known/keys"
 */
function openIdMetadataToKeysUri(openIdMetadataUrl: string): string {
  return openIdMetadataUrl.replace(/\/openidconfiguration$/, '/keys');
}

/**
 * Validator for inbound Teams activities.
 *
 * Classic bot activities use Bot Framework connector tokens. AgenticIdentity
 * activities use Entra tokens whose audience is the Agentic App Blueprint ID.
 */
export class InboundActivityTokenValidator {
  private jwtValidator: JwtValidator;
  private entraValidatorsByTenantId = new Map<string, JwtValidator>();
  private credentials?: Credentials;
  private appId: string;
  private cloud: CloudEnvironment;
  private logger?: ILogger;

  constructor(
    appId: string,
    tenantId?: string,
    serviceUrl?: string,
    logger?: ILogger,
    cloud?: CloudEnvironment
  ) {
    const env = cloud ?? PUBLIC;
    this.appId = appId;
    this.cloud = env;
    this.logger = logger;
    this.jwtValidator = new JwtValidator({
      clientId: appId,
      tenantId,
      loginEndpoint: env.loginEndpoint,
      validateIssuer: { allowedIssuer: env.tokenIssuer },
      validateServiceUrl: serviceUrl ? { expectedServiceUrl: serviceUrl } : undefined,
      jwksUriOptions: {
        type: 'uri',
        uri: openIdMetadataToKeysUri(env.openIdMetadataUrl),
      },
    }, logger);

    this.credentials = { clientId: appId, tenantId };
  }

  async check(authHeader: string, body: any): Promise<IToken> {
    // Extract token from "Bearer <token>" format
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.substring(7)
      : authHeader;

    if (!token) {
      throw new Error('No token provided');
    }

    const unverifiedPayload = this.decodePayload(token);
    const isEntraToken = this.isEntraIssuer(unverifiedPayload?.iss);
    const payload = isEntraToken
      ? await this.validateEntraToken(token, unverifiedPayload)
      : await this.jwtValidator.validateAccessToken(token, {
        validateServiceUrl: body.serviceUrl ? { expectedServiceUrl: body.serviceUrl } : undefined
      });

    if (!payload) {
      throw new Error('Invalid token');
    }

    const serviceUrl = body.serviceUrl || payload.serviceurl as string || '';

    // Convert JWT payload to IToken
    return {
      appId: payload.appid as string || this.credentials?.clientId || '',
      from: 'azure',
      fromId: payload.sub as string || '',
      serviceUrl,
      isExpired: () => false, // Already validated by JWT validator
    };
  }

  private decodePayload(rawToken: string): JwtPayload | null {
    return decodeJwtPayload(rawToken);
  }

  private isEntraIssuer(issuer: unknown): issuer is string {
    return typeof issuer === 'string' && (
      issuer.startsWith(this.cloud.loginEndpoint) || issuer.startsWith(ENTRA_V1_ISSUER_PREFIX)
    );
  }

  private async validateEntraToken(rawToken: string, unverifiedPayload: JwtPayload | null) {
    const tenantId = unverifiedPayload?.tid;
    if (!tenantId || typeof tenantId !== 'string') {
      throw new Error('Entra inbound token is missing tid');
    }
    // tid is unverified here and selects the signing keys, so it must not be able to alter the JWKS URL.
    if (!TENANT_ID_PATTERN.test(tenantId)) {
      throw new Error('Entra inbound token tid is not a valid tenant ID');
    }
    const allowedIssuers = [
      `${this.cloud.loginEndpoint}/${tenantId}/v2.0`,
      `${ENTRA_V1_ISSUER_PREFIX}${tenantId}/`,
    ];
    if (!allowedIssuers.includes(unverifiedPayload?.iss as string)) {
      throw new Error('Entra inbound token issuer does not match its tenant');
    }

    const validator = this.getEntraValidator(tenantId);
    // AgenticIdentity inbound Entra tokens currently do not include serviceurl.
    // Revisit service URL validation when the platform defines a signed claim.
    const payload = await validator.validateAccessToken(rawToken);
    if (payload) {
      this.validateEntraCallerApp(payload);
    }
    return payload;
  }

  /**
   * Requires the client app that requested the token to be the Agent 365 platform.
   * Entra v2 tokens carry the caller in `azp` and v1 tokens carry it in `appid`.
   * `appid` is only consulted when `azp` is absent, so a present but invalid `azp` is rejected.
   */
  private validateEntraCallerApp(payload: JwtPayload) {
    const callerAppId = 'azp' in payload ? payload.azp : payload.appid;
    if (typeof callerAppId !== 'string' || callerAppId.toLowerCase() !== AGENT_365_PLATFORM_APP_ID) {
      throw new Error('Entra inbound token caller app is not allowed');
    }
  }

  private getEntraValidator(tenantId: string) {
    const cachedValidator = this.entraValidatorsByTenantId.get(tenantId);
    if (cachedValidator) {
      return cachedValidator;
    }

    const validator = new JwtValidator({
      clientId: this.appId,
      tenantId,
      loginEndpoint: this.cloud.loginEndpoint,
      validateIssuer: { allowedTenantIds: [tenantId] },
      jwksUriOptions: { type: 'tenantId' },
    }, this.logger);
    this.entraValidatorsByTenantId.set(tenantId, validator);
    if (this.entraValidatorsByTenantId.size > MAX_ENTRA_VALIDATOR_CACHE_SIZE) {
      const oldestTenantId = this.entraValidatorsByTenantId.keys().next().value;
      if (oldestTenantId) {
        this.entraValidatorsByTenantId.delete(oldestTenantId);
      }
    }
    return validator;
  }
}
