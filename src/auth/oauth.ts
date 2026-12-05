import {
  createAppAccessTokenExpiry,
  createStoredUserTokens,
  createCredentialStoreFromEnv,
  createStoredUserTokensFromResponse,
  CredentialStoreError,
  isTokenExpired,
  type CredentialStore,
  type EbayUserTokenResponse,
} from '@/auth/credentialSession.js';
import { getBaseUrl, getDefaultScopes } from '@/config/environment.js';
import type {
  EbayAppAccessTokenResponse,
  EbayConfig,
  EbayUserToken,
  StoredTokenData,
} from '@/types/ebay.js';
import { LocaleEnum } from '@/types/ebayEnums.js';
import {
  describeHttpError,
  httpRequestEffect,
  isHttpError,
  type HttpRequestOptions,
} from '@/utils/http.js';
import { authLogger } from '@/utils/logger.js';
import { Data, Effect, Either } from 'effect';
import process from 'node:process';

/** OAuth operation names reported by {@link EbayOAuthError}. */
type OAuthOperation =
  | 'initialize'
  | 'getAccessToken'
  | 'getOrRefreshAppAccessToken'
  | 'exchangeCodeForToken'
  | 'refreshUserToken'
  | 'setUserTokens';

/** Tagged failure returned by migrated OAuth token Effects. */
export class EbayOAuthError extends Data.TaggedError('EbayOAuthError')<{
  /** OAuth client operation that failed. */
  readonly operation: OAuthOperation;
  /** Human-readable failure message safe to return at protocol boundaries. */
  readonly message: string;
  /** Lower-level transport, parsing, storage, or validation cause. */
  readonly cause?: unknown;
}> {}

/** Scope comparison returned by OAuth token status diagnostics. */
export interface OAuthTokenScopeInfo {
  /** Scopes carried by the current user token. */
  readonly tokenScopes: string[];
  /** Scopes expected for the configured eBay environment. */
  readonly environmentScopes: string[];
  /** Expected scopes missing from the current user token. */
  readonly missingScopes: string[];
}

/** Current in-memory OAuth token state used by status and diagnostic tools. */
export interface OAuthTokenInfo {
  /** Whether a non-expired user token is available. */
  readonly hasUserToken: boolean;
  /** Whether a non-expired app access token is available. */
  readonly hasAppAccessToken: boolean;
  /** Scope comparison details when a user token exposes its granted scopes. */
  readonly scopeInfo?: OAuthTokenScopeInfo;
}

const mapCredentialStoreError = (
  operation: OAuthOperation,
  message: string,
  cause: CredentialStoreError,
): EbayOAuthError =>
  new EbayOAuthError({
    operation,
    message: `${message}: ${cause.message}`,
    cause,
  });

const isCredentialPersistenceError = (error: EbayOAuthError): boolean =>
  error.cause instanceof CredentialStoreError;

/**
 * Minimum time between attempts to reload user tokens from the credential
 * store, so a genuinely revoked refresh token cannot hammer eBay's token
 * endpoint on every API call.
 */
export const STORE_RELOAD_MIN_INTERVAL_MS = 30_000;

/** OAuth error codes are short snake_case identifiers (e.g. `invalid_grant`). */
const OAUTH_ERROR_CODE = /^[a-z_]{1,64}$/;

/**
 * Secret-free summary of an OAuth failure, safe to write to logs.
 *
 * Carries only the failing operation, a failure kind, the HTTP status, and
 * eBay's OAuth error code. Never includes token values, request bodies,
 * response bodies, or credentials.
 */
export interface OAuthFailureSummary {
  /** OAuth client operation that failed. */
  readonly operation: OAuthOperation;
  /** Broad failure category. */
  readonly kind: 'http' | 'network' | 'timeout' | 'persistence' | 'other';
  /** HTTP status code when the token endpoint answered. */
  readonly httpStatus?: number;
  /** eBay OAuth error code (for example `invalid_grant`) when present. */
  readonly oauthError?: string;
}

/**
 * Summarize an OAuth failure for logging without leaking secrets.
 *
 * @param error - OAuth failure to summarize.
 * @returns Secret-free failure summary.
 *
 * @example
 * ```ts
 * authLogger.warn('Refresh failed', { failure: summarizeOAuthFailure(error) });
 * ```
 */
export const summarizeOAuthFailure = (error: EbayOAuthError): OAuthFailureSummary => {
  const { cause, operation } = error;
  if (cause instanceof CredentialStoreError) {
    return { operation, kind: 'persistence' };
  }
  if (isHttpError(cause)) {
    const kind = cause.isTimeout ? 'timeout' : cause.status === undefined ? 'network' : 'http';
    const body = cause.data;
    const code =
      typeof body === 'object' && body !== null && 'error' in body
        ? (body as { error?: unknown }).error
        : undefined;
    return {
      operation,
      kind,
      ...(cause.status === undefined ? {} : { httpStatus: cause.status }),
      ...(typeof code === 'string' && OAUTH_ERROR_CODE.test(code) ? { oauthError: code } : {}),
    };
  }
  return { operation, kind: 'other' };
};

const toIsoOrNull = (timestamp: number | null | undefined): string | null =>
  timestamp ? new Date(timestamp).toISOString() : null;

/** Secret-free snapshot of the in-memory auth state, safe to write to logs. */
export interface AuthStateSnapshot {
  /** Whether user credentials are loaded in memory. */
  readonly userLoaded: boolean;
  /** Whether the loaded user access credential is unexpired. */
  readonly userAccessValid: boolean;
  /** Expiry of the user access credential (ISO 8601), when loaded. */
  readonly userAccessExpiresAt: string | null;
  /** Expiry of the user refresh credential (ISO 8601), when loaded. */
  readonly userRefreshExpiresAt: string | null;
  /** Whether an unexpired application credential is cached. */
  readonly appAccessValid: boolean;
  /** Expiry of the cached application credential (ISO 8601), when cached. */
  readonly appAccessExpiresAt: string | null;
}

/** Outcome of resolving the user access credential for a request. */
type UserAccessResolution =
  | { readonly status: 'ok'; readonly accessToken: string }
  | { readonly status: 'reauthorize' }
  | { readonly status: 'none' };

/**
 * Manages eBay OAuth 2.0 authentication
 * Loads tokens exclusively from validated runtime config
 * Supports both client credentials (app tokens) and user access tokens with refresh
 */
export class EbayOAuthClient {
  private appAccessToken: string | null = null;
  private appAccessTokenExpiry = 0;
  private userTokens: StoredTokenData | null = null;
  /** Timestamp of the last attempt to reload user tokens from the credential store. */
  private lastStoreReloadAttemptAt = 0;
  /** Set by {@link clearAllTokens} so an explicit clear is not undone by a store reload. */
  private storeReloadSuppressed = false;

  constructor(
    private config: EbayConfig,
    private credentialStore: CredentialStore = createCredentialStoreFromEnv(
      // biome-ignore lint/style/noProcessEnv: EBAY_CREDENTIAL_STORE selects the store once, at client construction.
      process.env,
    ),
  ) {}

  /**
   * Execute an OAuth token endpoint request and map HTTP failures once.
   */
  private requestOAuthToken<T>(
    operation: OAuthOperation,
    failureMessage: string,
    options: HttpRequestOptions,
  ): Effect.Effect<T, EbayOAuthError> {
    return httpRequestEffect<T>(options).pipe(
      Effect.map((response) => response.data),
      Effect.mapError(
        (cause) =>
          new EbayOAuthError({
            operation,
            message: `${failureMessage}: ${describeHttpError(cause)}`,
            cause,
          }),
      ),
    );
  }

  /**
   * Initialize user tokens from validated runtime config.
   *
   * @returns An Effect that completes after loading and refreshing configured tokens.
   *
   * @example
   * ```ts
   * await Effect.runPromise(oauthClient.initialize());
   * ```
   */
  initialize = (): Effect.Effect<void> =>
    Effect.gen(this, function* () {
      const configRefreshToken = this.config.refreshToken;
      const configAccessToken = this.config.accessToken ?? '';
      const configAppToken = this.config.appAccessToken ?? '';
      const locale = this.config?.locale || LocaleEnum.en_US;

      if (configRefreshToken) {
        authLogger.info('Loading tokens from runtime config');

        this.userTokens = createStoredUserTokens({
          config: { ...this.config, locale },
          envAppToken: configAppToken,
          accessToken: configAccessToken,
          refreshToken: configRefreshToken,
        });

        this.logAuthState('startup_user_loaded_from_config');

        // Immediately refresh to get a valid access token and scopes
        authLogger.info('Refreshing access token using refresh token from .env');
        const refreshed = yield* Effect.either(this.refreshUserToken());

        if (Either.isLeft(refreshed)) {
          const error = refreshed.left;
          if (isCredentialPersistenceError(error)) {
            authLogger.error('Access token refreshed but could not be persisted', {
              failure: summarizeOAuthFailure(error),
              hint: 'The refreshed token remains available for this process, but the credential file must be writable to survive a restart',
            });
          } else {
            authLogger.error('Failed to refresh access token', {
              failure: summarizeOAuthFailure(error),
              hint: 'The configured EBAY_USER_REFRESH_TOKEN may be invalid or expired',
            });
            // Clear tokens only when the user refresh itself failed. Later API
            // calls retry by reloading from the credential store.
            this.userTokens = null;
          }
          this.logAuthState('startup_user_refresh_failed', 'warn', summarizeOAuthFailure(error));
        } else {
          authLogger.info('Access token refreshed successfully');
          this.logAuthState('startup_user_refreshed');
        }

        if (this.userTokens) {
          // The app token is independent of the user token: failing to mint it
          // must never discard valid user tokens (this used to leave the process
          // reporting hasUserToken:false and returning 403 until restart).
          const appToken = yield* Effect.either(this.getOrRefreshAppAccessToken());
          if (Either.isLeft(appToken)) {
            this.logAuthState(
              'startup_app_token_failed_user_tokens_kept',
              'warn',
              summarizeOAuthFailure(appToken.left),
            );
          }
        }
      }
    });

  /**
   * Secret-free snapshot of the in-memory auth state for logs and diagnostics.
   *
   * @returns Booleans and expiry times only; never token values.
   *
   * @example
   * ```ts
   * const state = oauthClient.describeAuthState();
   * ```
   */
  describeAuthState(): AuthStateSnapshot {
    const tokens = this.userTokens;
    return {
      userLoaded: tokens !== null,
      userAccessValid: tokens !== null && !this.isUserAccessTokenExpired(tokens),
      userAccessExpiresAt: toIsoOrNull(tokens?.userAccessTokenExpiry),
      userRefreshExpiresAt: toIsoOrNull(tokens?.userRefreshTokenExpiry),
      appAccessValid: this.appAccessToken !== null && !isTokenExpired(this.appAccessTokenExpiry),
      appAccessExpiresAt: this.appAccessToken ? toIsoOrNull(this.appAccessTokenExpiry) : null,
    };
  }

  /**
   * Log an auth state transition with a secret-free state snapshot.
   */
  private logAuthState(
    event: string,
    level: 'info' | 'warn' | 'error' = 'info',
    failure?: OAuthFailureSummary,
  ): void {
    authLogger[level](`Auth state: ${event}`, {
      event,
      ...this.describeAuthState(),
      ...(failure ? { failure } : {}),
    });
  }

  /**
   * Reload user tokens from the credential store (`.env`) and refresh them.
   *
   * Recovers a process whose in-memory user tokens were lost (or whose refresh
   * failed) while the credential file still holds valid credentials, without
   * requiring a restart or re-authorization. Attempts are rate limited by
   * {@link STORE_RELOAD_MIN_INTERVAL_MS} and skipped after {@link clearAllTokens}.
   *
   * @param reason - Short label recorded in the auth state log.
   * @returns An Effect that succeeds with true when valid user tokens are loaded.
   *
   * @example
   * ```ts
   * const recovered = await Effect.runPromise(oauthClient.reloadUserTokensFromStore('manual'));
   * ```
   */
  reloadUserTokensFromStore = (reason: string): Effect.Effect<boolean> =>
    Effect.gen(this, function* () {
      const store = this.credentialStore;
      if (this.storeReloadSuppressed || typeof store.read !== 'function') {
        return false;
      }

      const now = Date.now();
      if (now - this.lastStoreReloadAttemptAt < STORE_RELOAD_MIN_INTERVAL_MS) {
        return false;
      }
      this.lastStoreReloadAttemptAt = now;

      const stored = yield* Effect.either(store.read());
      if (Either.isLeft(stored)) {
        authLogger.warn('Auth state: store_reload_read_failed', {
          event: 'store_reload_read_failed',
          reason,
          ...this.describeAuthState(),
          failure: { operation: 'getAccessToken', kind: 'persistence' },
        });
        return false;
      }

      const refreshToken = stored.right.EBAY_USER_REFRESH_TOKEN ?? '';
      if (!refreshToken) {
        authLogger.info('Auth state: store_reload_no_user_credentials', {
          event: 'store_reload_no_user_credentials',
          reason,
          ...this.describeAuthState(),
        });
        return false;
      }

      const accessToken = stored.right.EBAY_USER_ACCESS_TOKEN ?? '';
      const locale = this.config?.locale || LocaleEnum.en_US;
      const previousTokens = this.userTokens;
      this.userTokens = createStoredUserTokens({
        config: { ...this.config, locale },
        envAppToken: stored.right.EBAY_APP_ACCESS_TOKEN ?? this.config.appAccessToken ?? '',
        accessToken,
        refreshToken,
      });
      this.config = { ...this.config, accessToken, refreshToken };

      // The stored access token's real expiry is unknown, so always refresh.
      const refreshed = yield* Effect.either(this.refreshUserToken());
      if (Either.isRight(refreshed)) {
        authLogger.info('Auth state: store_reload_recovered', {
          event: 'store_reload_recovered',
          reason,
          ...this.describeAuthState(),
        });
        return true;
      }

      const failure = summarizeOAuthFailure(refreshed.left);
      if (
        isCredentialPersistenceError(refreshed.left) &&
        this.userTokens &&
        !this.isUserAccessTokenExpired(this.userTokens)
      ) {
        authLogger.warn('Auth state: store_reload_recovered_not_persisted', {
          event: 'store_reload_recovered_not_persisted',
          reason,
          ...this.describeAuthState(),
          failure,
        });
        return true;
      }

      this.userTokens =
        previousTokens && !this.isUserAccessTokenExpired(previousTokens) ? previousTokens : null;
      authLogger.error('Auth state: store_reload_refresh_failed', {
        event: 'store_reload_refresh_failed',
        reason,
        ...this.describeAuthState(),
        failure,
      });
      return false;
    });

  /**
   * Check if user tokens are available.
   *
   * @returns True when user tokens are currently loaded in memory.
   *
   * @example
   * ```ts
   * const hasTokens = oauthClient.hasUserTokens();
   * ```
   */
  hasUserTokens(): boolean {
    return this.userTokens !== null;
  }

  /**
   * Check if user access token is expired
   */
  private isUserAccessTokenExpired(tokens: StoredTokenData): boolean {
    return isTokenExpired(tokens.userAccessTokenExpiry);
  }

  /**
   * Check if user refresh token is expired
   */
  private isUserRefreshTokenExpired(tokens: StoredTokenData): boolean {
    return isTokenExpired(tokens.userRefreshTokenExpiry);
  }

  /**
   * Get a valid access token, with priority order:
   * 1. User access token (if available and valid, or refreshable)
   * 2. App access token from client credentials (fallback)
   *
   * @returns An Effect that succeeds with the token used for eBay API requests.
   *
   * @example
   * ```ts
   * const token = await Effect.runPromise(oauthClient.getAccessToken());
   * ```
   */
  getAccessToken = (): Effect.Effect<string, EbayOAuthError> =>
    Effect.gen(this, function* () {
      // Try to use user token first (refreshing or reloading from .env as needed)
      const resolution = yield* this.resolveUserAccessToken();
      if (resolution.status === 'ok') {
        return resolution.accessToken;
      }
      if (resolution.status === 'reauthorize') {
        return yield* Effect.fail(
          new EbayOAuthError({
            operation: 'getAccessToken',
            message:
              'User authorization expired. Please update EBAY_USER_REFRESH_TOKEN in .env with a new refresh token.',
          }),
        );
      }

      // Fallback to app access token (client credentials)
      if (this.appAccessToken && !isTokenExpired(this.appAccessTokenExpiry)) {
        return this.appAccessToken;
      }

      return yield* this.getOrRefreshAppAccessToken();
    });

  /**
   * Resolve a valid user access token: use the cached one, refresh it, or as a
   * last resort reload credentials from the store before giving up.
   */
  private resolveUserAccessToken = (): Effect.Effect<UserAccessResolution> =>
    Effect.gen(this, function* () {
      let refreshExpired = false;

      if (this.userTokens) {
        // Check if access token is still valid
        if (!this.isUserAccessTokenExpired(this.userTokens)) {
          return { status: 'ok', accessToken: this.userTokens.userAccessToken } as const;
        }

        if (this.isUserRefreshTokenExpired(this.userTokens)) {
          authLogger.error('User refresh token expired. User needs to re-authorize.');
          this.userTokens = null;
          refreshExpired = true;
          this.logAuthState('user_refresh_expired', 'error');
        } else {
          const refreshed = yield* Effect.either(this.refreshUserToken());

          if (Either.isRight(refreshed) && this.userTokens) {
            this.logAuthState('user_refreshed');
            return { status: 'ok', accessToken: this.userTokens.userAccessToken } as const;
          }

          if (Either.isLeft(refreshed)) {
            const failure = summarizeOAuthFailure(refreshed.left);
            if (
              isCredentialPersistenceError(refreshed.left) &&
              this.userTokens &&
              !this.isUserAccessTokenExpired(this.userTokens)
            ) {
              authLogger.error('User token refreshed but could not be persisted', {
                failure,
                hint: 'Using the valid refreshed token for this process only',
              });
              return { status: 'ok', accessToken: this.userTokens.userAccessToken } as const;
            }

            authLogger.error('Failed to refresh user token', { failure });
            // Clear tokens only when no valid refreshed access token remains.
            this.userTokens = null;
            this.logAuthState('user_cleared_after_refresh_failure', 'error', failure);
          }
        }
      }

      // No usable user token in memory: the credential file may still hold
      // valid credentials (written by setup or by another process).
      const recovered = yield* this.reloadUserTokensFromStore(
        refreshExpired ? 'refresh_expired' : 'no_user_token_in_memory',
      );
      if (recovered && this.userTokens && !this.isUserAccessTokenExpired(this.userTokens)) {
        return { status: 'ok', accessToken: this.userTokens.userAccessToken } as const;
      }

      if (refreshExpired) {
        return { status: 'reauthorize' } as const;
      }
      return { status: 'none' } as const;
    });

  /**
   * Set user access token and refresh token.
   *
   * Stores tokens in memory and updates `.env` for persistence.
   *
   * @param accessToken - User access token returned by eBay OAuth.
   * @param refreshToken - User refresh token returned by eBay OAuth.
   * @param accessTokenExpiry - Optional access-token expiry timestamp in milliseconds.
   * @param refreshTokenExpiry - Optional refresh-token expiry timestamp in milliseconds.
   * @returns An Effect that completes after the tokens are stored and persisted.
   *
   * @example
   * ```ts
   * await Effect.runPromise(oauthClient.setUserTokens(accessToken, refreshToken));
   * ```
   */
  setUserTokens = (
    accessToken: string,
    refreshToken: string,
    accessTokenExpiry?: number,
    refreshTokenExpiry?: number,
  ): Effect.Effect<void, EbayOAuthError> =>
    Effect.gen(this, function* () {
      this.storeReloadSuppressed = false;
      this.userTokens = createStoredUserTokens({
        config: this.config,
        accessToken,
        refreshToken,
        accessTokenExpiry,
        refreshTokenExpiry,
      });

      yield* this.credentialStore
        .write({
          EBAY_USER_ACCESS_TOKEN: accessToken,
          EBAY_USER_REFRESH_TOKEN: refreshToken,
        })
        .pipe(
          Effect.mapError((cause) =>
            mapCredentialStoreError('setUserTokens', 'Failed to persist user tokens', cause),
          ),
        );
    });

  /**
   * Get or refresh the app access token using the client credentials flow.
   * This method ensures that a valid app access token is always available.
   * Rate limit: 1,000 requests/day
   *
   * @returns An Effect that succeeds with a cached or newly minted app access token.
   *
   * @example
   * ```ts
   * const appToken = await Effect.runPromise(oauthClient.getOrRefreshAppAccessToken());
   * ```
   */
  getOrRefreshAppAccessToken = (): Effect.Effect<string, EbayOAuthError> =>
    Effect.gen(this, function* () {
      // Return cached token if still valid
      if (this.appAccessToken && !isTokenExpired(this.appAccessTokenExpiry)) {
        return this.appAccessToken;
      }

      const authUrl = `${getBaseUrl(this.config.environment, this.config.apiBaseUrl)}/identity/v1/oauth2/token`;
      const credentials = Buffer.from(
        `${this.config.clientId}:${this.config.clientSecret}`,
      ).toString('base64');

      // Client credentials flow only supports basic scope
      // User authorization flows can request additional scopes
      const scopeParam = 'https://api.ebay.com/oauth/api_scope';

      const tokenData = yield* this.requestOAuthToken<EbayAppAccessTokenResponse>(
        'getOrRefreshAppAccessToken',
        'Failed to get app access token',
        {
          method: 'POST',
          url: authUrl,
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            scope: scopeParam,
          }),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${credentials}`,
          },
        },
      );

      this.appAccessToken = tokenData.access_token;
      this.appAccessTokenExpiry = createAppAccessTokenExpiry(tokenData.expires_in);

      // Update .env file with app access token
      yield* this.credentialStore
        .write({
          EBAY_APP_ACCESS_TOKEN: this.appAccessToken ?? '',
        })
        .pipe(
          Effect.mapError((cause) =>
            mapCredentialStoreError(
              'getOrRefreshAppAccessToken',
              'Failed to persist app access token',
              cause,
            ),
          ),
        );

      this.config = {
        ...this.config,
        appAccessToken: this.appAccessToken,
      };

      return this.appAccessToken;
    });

  /**
   * Exchange authorization code for user access token.
   *
   * Persists received tokens to `.env` automatically.
   *
   * @param code - Authorization code received from eBay's OAuth redirect.
   * @returns An Effect that succeeds with eBay's user token response.
   *
   * @example
   * ```ts
   * const token = await Effect.runPromise(oauthClient.exchangeCodeForToken(code));
   * ```
   */
  exchangeCodeForToken = (code: string): Effect.Effect<EbayUserToken, EbayOAuthError> =>
    Effect.gen(this, function* () {
      if (!this.config.redirectUri) {
        return yield* Effect.fail(
          new EbayOAuthError({
            operation: 'exchangeCodeForToken',
            message: 'Redirect URI is required for authorization code exchange',
          }),
        );
      }

      const tokenUrl = `${getBaseUrl(this.config.environment, this.config.apiBaseUrl)}/identity/v1/oauth2/token`;
      const credentials = Buffer.from(
        `${this.config.clientId}:${this.config.clientSecret}`,
      ).toString('base64');

      const tokenData = yield* this.requestOAuthToken<EbayUserToken>(
        'exchangeCodeForToken',
        'Failed to exchange code for token',
        {
          method: 'POST',
          url: tokenUrl,
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: this.config.redirectUri,
          }),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${credentials}`,
          },
        },
      );

      // Authorization-code exchange must return a refresh token; without it we
      // cannot persist durable user credentials and must not claim success.
      const refreshToken = tokenData.refresh_token;
      if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        return yield* Effect.fail(
          new EbayOAuthError({
            operation: 'exchangeCodeForToken',
            message:
              'eBay token response did not include a non-empty refresh_token; cannot complete authorization code exchange',
          }),
        );
      }

      this.storeReloadSuppressed = false;
      this.userTokens = createStoredUserTokensFromResponse({
        config: this.config,
        tokenData,
      });

      // Persist tokens to .env so they survive process restarts.
      yield* this.credentialStore
        .write({
          EBAY_USER_ACCESS_TOKEN: tokenData.access_token,
          EBAY_USER_REFRESH_TOKEN: refreshToken,
        })
        .pipe(
          Effect.mapError((cause) =>
            mapCredentialStoreError(
              'exchangeCodeForToken',
              'Failed to persist exchanged user tokens',
              cause,
            ),
          ),
        );
      this.config = {
        ...this.config,
        accessToken: tokenData.access_token,
        refreshToken: refreshToken,
      };

      return tokenData;
    });

  /**
   * Refresh user access token using the stored refresh token.
   *
   * This method is public so tools can recover from authentication errors.
   *
   * @returns An Effect that completes after the user token is refreshed and persisted.
   *
   * @example
   * ```ts
   * await Effect.runPromise(oauthClient.refreshUserToken());
   * ```
   */
  refreshUserToken = (): Effect.Effect<void, EbayOAuthError> =>
    Effect.gen(this, function* () {
      if (!this.userTokens) {
        return yield* Effect.fail(
          new EbayOAuthError({
            operation: 'refreshUserToken',
            message: 'No user tokens available to refresh',
          }),
        );
      }

      // Use the token endpoint, not the authorization endpoint
      const authUrl = `${getBaseUrl(this.config.environment, this.config.apiBaseUrl)}/identity/v1/oauth2/token`;
      const credentials = Buffer.from(
        `${this.config.clientId}:${this.config.clientSecret}`,
      ).toString('base64');

      // Prepare refresh token request parameters
      // Note: We do NOT include scopes in refresh requests as eBay will return
      // the scopes that were originally granted to the refresh token
      const params: Record<string, string> = {
        grant_type: 'refresh_token',
        refresh_token: this.userTokens.userRefreshToken,
      };

      const tokenData = yield* this.requestOAuthToken<EbayUserTokenResponse>(
        'refreshUserToken',
        'Failed to refresh token',
        {
          method: 'POST',
          url: authUrl,
          body: new URLSearchParams(params),
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${credentials}`,
          },
        },
      );

      this.userTokens = createStoredUserTokensFromResponse({
        config: this.config,
        previousTokens: this.userTokens,
        tokenData,
      });

      // Update .env file with new tokens
      const envUpdates: Record<string, string> = {
        EBAY_USER_ACCESS_TOKEN: tokenData.access_token,
      };

      // Reconcile persisted config with the authoritative in-memory refresh token.
      if (this.userTokens.userRefreshToken !== this.config.refreshToken) {
        envUpdates.EBAY_USER_REFRESH_TOKEN = this.userTokens.userRefreshToken;
      }

      // Write updates to .env file
      yield* this.credentialStore
        .write(envUpdates)
        .pipe(
          Effect.mapError((cause) =>
            mapCredentialStoreError(
              'refreshUserToken',
              'Failed to persist refreshed user token',
              cause,
            ),
          ),
        );
      this.config = {
        ...this.config,
        accessToken: tokenData.access_token,
        refreshToken: this.userTokens.userRefreshToken,
      };
    });

  /**
   * Check if currently authenticated with user or app credentials.
   *
   * @returns True when a non-expired user token or app token is available.
   *
   * @example
   * ```ts
   * const authenticated = oauthClient.isAuthenticated();
   * ```
   */
  isAuthenticated(): boolean {
    if (this.userTokens && !this.isUserAccessTokenExpired(this.userTokens)) {
      return true;
    }
    return this.appAccessToken !== null && !isTokenExpired(this.appAccessTokenExpiry);
  }

  /**
   * Clear all authentication tokens from memory.
   *
   * To persist this change, remove `EBAY_USER_REFRESH_TOKEN` from `.env`.
   * Automatic reloads from `.env` stay disabled until new user tokens are set.
   *
   * @returns Nothing; the in-memory token cache is cleared synchronously.
   *
   * @example
   * ```ts
   * oauthClient.clearAllTokens();
   * ```
   */
  clearAllTokens(): void {
    this.appAccessToken = null;
    this.appAccessTokenExpiry = 0;
    this.userTokens = null;
    // An explicit clear must not be silently undone by reloading from `.env`.
    this.storeReloadSuppressed = true;
    this.logAuthState('tokens_cleared');
  }

  /**
   * Get current token info for debugging and status tools.
   *
   * @returns Token availability and scope comparison details.
   *
   * @example
   * ```ts
   * const tokenInfo = oauthClient.getTokenInfo();
   * ```
   */
  getTokenInfo(): OAuthTokenInfo {
    const tokenInfo: OAuthTokenInfo = {
      hasUserToken: this.userTokens !== null && !this.isUserAccessTokenExpired(this.userTokens),
      hasAppAccessToken: this.appAccessToken !== null && Date.now() < this.appAccessTokenExpiry,
    };

    // Add scope comparison info if user tokens are available
    if (this.userTokens?.scope) {
      const tokenScopes = this.userTokens.scope.split(' ');
      const environmentScopes = getDefaultScopes(this.config.environment);
      const tokenScopeSet = new Set(tokenScopes);
      const missingScopes = environmentScopes.filter((scope) => !tokenScopeSet.has(scope));

      return {
        ...tokenInfo,
        scopeInfo: {
          tokenScopes,
          environmentScopes,
          missingScopes,
        },
      };
    }

    return tokenInfo;
  }

  /**
   * Get internal user tokens for debugging and status tools.
   *
   * @returns The loaded user token data, or null when no user token is available.
   *
   * @example
   * ```ts
   * const tokens = oauthClient.getUserTokens();
   * ```
   *
   * @internal
   */
  getUserTokens(): StoredTokenData | null {
    return this.userTokens;
  }

  /**
   * Get internal app access token cached value for debugging and status tools.
   *
   * @returns The cached app access token, or null when no token is cached.
   *
   * @example
   * ```ts
   * const appToken = oauthClient.getCachedAppAccessToken();
   * ```
   *
   * @internal
   */
  getCachedAppAccessToken(): string | null {
    return this.appAccessToken;
  }

  /**
   * Get internal app access token expiry for debugging and status tools.
   *
   * @returns The cached app access token expiry timestamp in milliseconds.
   *
   * @example
   * ```ts
   * const expiresAt = oauthClient.getCachedAppAccessTokenExpiry();
   * ```
   *
   * @internal
   */
  getCachedAppAccessTokenExpiry(): number {
    return this.appAccessTokenExpiry;
  }
}
