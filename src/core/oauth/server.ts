import type { AuditSink } from '../audit';
import { sha256Hex } from '../auth';
import { UpstreamHttpError } from '../errors';
import type { Principal } from '../principal';
import { readLimited, type FetchFn } from '../upstream';
import { createClientRegistry, isLoopbackHost, type RegisteredClient } from './clients';
import { createKeyring, isPkceValue, randomToken, sha256Base64Url, timingSafeEqual, verifyPkce } from './crypto';
import { consentPage, errorPage, pageHeaders } from './pages';
import type { OAuthStore } from './store';
import {
  UpstreamGrantError,
  exchangeUpstreamCode,
  refreshUpstreamTokens,
  upstreamAuthorizeUrl,
  type UpstreamOAuthConfig,
  type UpstreamTokens,
} from './upstream-oauth';

/**
 * Per-user sign-in for the MCP endpoint. The server is its own OAuth 2.1
 * authorization server, as the MCP spec expects, and hands the actual login to
 * the upstream system's OAuth 2.0:
 *
 *   MCP client ──▶ /oauth/authorize ──▶ consent page ──▶ upstream sign-in
 *   MCP client ◀── code + iss ◀── /oauth/callback ◀────────────┘
 *
 * Each person ends up with their own upstream token, kept on the server. MCP
 * calls carry an access token from this server, never the upstream one.
 */

export interface OAuthAccount {
  /** Stable id of the person in the upstream system. It shows up in audit logs. */
  userId: string;
  /** The upstream account, workspace, or company the person belongs to. */
  tenantId: string;
  /** Role on this server, such as "viewer" or "editor". It decides which tools the person sees. */
  role: string;
}

/** Throw it from resolveAccount to turn someone away. They're told the account can't use this server. */
export class AccountRejectedError extends Error {
  override readonly name = 'AccountRejectedError';
}

export interface OAuthServerOptions {
  /** Public origin of this server, such as `https://mcp.example.com`. It's the OAuth issuer. */
  issuer: string;
  /** Path of the MCP endpoint. Default `/mcp`. */
  resourcePath?: string;
  /** Name on the consent page and in the resource metadata. */
  serverName: string;
  /** 32+ bytes. Seals access tokens, consent pages, and stored upstream tokens. Changing it signs everyone out. */
  secret: string | Uint8Array;
  store: OAuthStore;
  /** The MCP scopes on offer, each with what it allows in plain words. Order is kept on the consent page. */
  scopes: Readonly<Record<string, string>>;
  /** Scopes granted when a client asks for none this server knows. Default: all of them. */
  defaultScopes?: readonly string[];
  upstream: UpstreamOAuthConfig;
  /**
   * Who signed in, worked out with their upstream access token. Runs after
   * sign-in and again on every refresh, so a person who loses access upstream
   * is signed out at the next refresh. Throw AccountRejectedError to refuse.
   * An upstream 401 or 403 counts as a refusal.
   */
  resolveAccount(input: { accessToken: string; scopes: readonly string[] }): Promise<OAuthAccount>;
  /** Clients set up ahead of time. */
  clients?: readonly RegisteredClient[];
  /** Exact redirect URIs to allow on top of Claude's, ChatGPT's, and loopback. */
  extraRedirectUris?: readonly string[];
  /** Accept Client ID Metadata Documents. Default true. */
  metadataDocuments?: boolean;
  /** Accept dynamic client registration. Default true. */
  dynamicRegistration?: boolean;
  /** Fetch used for client metadata documents. */
  clientMetadataFetch?: FetchFn;
  /** Access token lifetime in seconds. Default 3600. Never longer than the upstream token's. */
  accessTokenTtlSeconds?: number;
  /** How long an unused connection lasts, in seconds. Default 30 days. Each refresh starts it over. */
  refreshTokenTtlSeconds?: number;
  audit: AuditSink;
  /** Clock in milliseconds. For tests. */
  now?: () => number;
}

export interface VerifiedAccess {
  principal: Principal;
  /** The person's upstream access token, for upstream calls made on their behalf. */
  upstreamToken: string;
  scopes: string[];
  /** Client label for logs. */
  clientId: string;
  /** Seconds since the epoch. */
  expiresAt: number;
}

export interface OAuthServer {
  readonly issuer: string;
  /** The MCP endpoint's URL, which is the token audience. */
  readonly resource: string;
  readonly resourceMetadataUrl: string;
  /** Answers the OAuth and metadata routes. Undefined for any other path. */
  handle(request: Request): Promise<Response | undefined>;
  verifyAccessToken(token: string): Promise<VerifiedAccess | undefined>;
  /** The WWW-Authenticate value for a 401 from the MCP endpoint. */
  challenge(error?: { error: string; description: string }): string;
}

/** Access tokens from this server start with this, so they're never mistaken for MCP API keys. */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'at1.';
const REFRESH_TOKEN = /^rt1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

const PATHS = {
  resourceMetadata: '/.well-known/oauth-protected-resource',
  serverMetadata: '/.well-known/oauth-authorization-server',
  authorize: '/oauth/authorize',
  callback: '/oauth/callback',
  token: '/oauth/token',
  register: '/oauth/register',
  revoke: '/oauth/revoke',
} as const;

/** A consent page is good for 10 minutes, and so is the trip through the upstream sign-in. */
const CONSENT_TTL_SECONDS = 600;
const PENDING_TTL_SECONDS = 600;
const CODE_TTL_SECONDS = 300;
/** A refresh token just replaced still works this long, so a retried refresh gets the same answer. */
const REFRESH_GRACE_MS = 2 * 60 * 1000;
/** Refresh the upstream token when it has less than this left. */
const UPSTREAM_REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** How long one request may hold a grant while it refreshes the upstream token. */
const LEASE_MS = 15_000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_STATE_LENGTH = 1024;

/** Sealed into the consent page and sent back with the answer. */
interface ConsentRequest {
  /** Expiry, in milliseconds. */
  exp: number;
  /** Hash of the CSRF cookie the page was shown with. */
  csrf: string;
  cid: string;
  ru: string;
  st?: string;
  cc: string;
  sc: string[];
}

/** One trip through the upstream sign-in, from consent to callback. */
interface PendingFlow {
  cid: string;
  label: string;
  ru: string;
  st?: string;
  cc: string;
  sc: string[];
  /** Hash of the cookie that ties the flow to the browser that approved it. */
  bind: string;
  /** PKCE verifier for the upstream. */
  ver?: string;
}

interface CodeRecord {
  cid: string;
  label: string;
  ru: string;
  cc: string;
  sc: string[];
  account: OAuthAccount;
  /** Sealed upstream tokens. */
  up: string;
}

/** One connected client for one person: the refresh state and the upstream tokens. */
interface GrantRecord {
  cid: string;
  label: string;
  sc: string[];
  account: OAuthAccount;
  /** Sealed upstream tokens. */
  up: string;
  rt: {
    /** Hash of the current refresh secret. */
    cur: string;
    /** Hash of the one before it, good for REFRESH_GRACE_MS after `at`. */
    prev?: string;
    /** When the current secret was issued, in milliseconds. */
    at: number;
    /** The current secret, sealed, to answer a retried refresh with the same token. */
    sealed: string;
  };
  /** While set and in the future, another request is refreshing the upstream token. */
  lease?: number;
}

interface AccessTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  ten: string;
  role: string;
  scope: string;
  cid: string;
  gid: string;
  iat: number;
  exp: number;
  up: string;
}

type TokenErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unsupported_grant_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'temporarily_unavailable';

export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const issuerUrl = new URL(options.issuer);
  if (issuerUrl.protocol !== 'https:' && !(issuerUrl.protocol === 'http:' && isLoopbackHost(issuerUrl.hostname))) {
    throw new Error('The OAuth issuer must use https (http is allowed on localhost only)');
  }
  if (issuerUrl.pathname !== '/' || issuerUrl.search || issuerUrl.hash || issuerUrl.username) {
    throw new Error('The OAuth issuer must be a bare origin, such as https://mcp.example.com');
  }
  const issuer = issuerUrl.origin;
  const resourcePath = options.resourcePath ?? '/mcp';
  const resource = issuer + resourcePath;
  const resourceMetadataUrl = issuer + PATHS.resourceMetadata + resourcePath;
  const scopeNames = Object.keys(options.scopes);
  if (scopeNames.length === 0 || !scopeNames.every((name) => /^[A-Za-z0-9_.:-]{1,64}$/.test(name))) {
    throw new Error('List at least one OAuth scope, made of letters, digits, "_", ".", ":" and "-"');
  }
  const defaultScopes = options.defaultScopes ?? scopeNames;
  if (!defaultScopes.every((scope) => scopeNames.includes(scope))) throw new Error('defaultScopes names an unknown scope');

  const now = options.now ?? (() => Date.now());
  const audit = options.audit;
  const store = options.store;
  const upstream = options.upstream;
  const keyring = createKeyring(options.secret);
  const registry = createClientRegistry({
    keyring,
    now,
    ...(options.clients ? { registered: options.clients } : {}),
    ...(options.extraRedirectUris ? { extraRedirectUris: options.extraRedirectUris } : {}),
    ...(options.metadataDocuments !== undefined ? { metadataDocuments: options.metadataDocuments } : {}),
    ...(options.dynamicRegistration !== undefined ? { dynamicRegistration: options.dynamicRegistration } : {}),
    ...(options.clientMetadataFetch ? { fetch: options.clientMetadataFetch } : {}),
  });
  const accessTtl = options.accessTokenTtlSeconds ?? 3600;
  const refreshTtl = options.refreshTokenTtlSeconds ?? 30 * 24 * 60 * 60;
  const callbackUrl = issuer + PATHS.callback;
  const secureCookies = issuerUrl.protocol === 'https:';
  const cookiePrefix = secureCookies ? '__Host-' : '';
  const authMethods = registry.hasConfidentialClients
    ? ['none', 'client_secret_basic', 'client_secret_post']
    : ['none'];

  // ── Metadata ────────────────────────────────────────────────────────────

  function resourceMetadata(): Record<string, unknown> {
    return {
      resource,
      authorization_servers: [issuer],
      scopes_supported: scopeNames,
      bearer_methods_supported: ['header'],
      resource_name: options.serverName,
    };
  }

  function serverMetadata(): Record<string, unknown> {
    return {
      issuer,
      authorization_endpoint: issuer + PATHS.authorize,
      token_endpoint: issuer + PATHS.token,
      ...(registry.dynamicRegistration ? { registration_endpoint: issuer + PATHS.register } : {}),
      revocation_endpoint: issuer + PATHS.revoke,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: authMethods,
      revocation_endpoint_auth_methods_supported: authMethods,
      code_challenge_methods_supported: ['S256'],
      // offline_access belongs here only, not in the resource metadata or the challenge.
      scopes_supported: [...scopeNames, 'offline_access'],
      client_id_metadata_document_supported: registry.metadataDocuments,
      authorization_response_iss_parameter_supported: true,
    };
  }

  // ── Authorization: consent page ─────────────────────────────────────────

  async function authorizePage(request: Request, url: URL): Promise<Response> {
    const q = url.searchParams;
    const clientId = q.get('client_id');
    if (!clientId) return page(400, 'The request is missing a client id.');
    const client = await registry.resolve(clientId);
    if (!client) {
      audit({ event: 'oauth_consent', outcome: 'unknown_client' });
      return page(400, 'This app isn’t registered here, or its details couldn’t be loaded.');
    }
    const redirectUri = q.get('redirect_uri') ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : null);
    if (!redirectUri || !registry.allowsRedirect(client, redirectUri)) {
      audit({ event: 'oauth_consent', client: client.label, outcome: 'redirect_refused' });
      return page(400, 'The app asked to send you somewhere this server doesn’t allow.');
    }

    // The redirect URI is trusted from here on, so errors go back to the app.
    const state = q.get('state') ?? undefined;
    const fail = (error: string, description: string) => {
      audit({ event: 'oauth_consent', client: client.label, outcome: error });
      return redirectToClient(redirectUri, { error, error_description: description, state });
    };
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
    const challenge = q.get('code_challenge');
    if (!isPkceValue(challenge) || q.get('code_challenge_method') !== 'S256') {
      return fail('invalid_request', 'PKCE with S256 is required.');
    }
    if (state !== undefined && state.length > MAX_STATE_LENGTH) return fail('invalid_request', 'The state is too long.');
    const target = q.get('resource');
    if (target !== null && !isOurResource(target)) return fail('invalid_target', 'This server only issues tokens for its own MCP endpoint.');

    const scopes = pickScopes(q.get('scope'));
    const csrf = readCookie(request, 'oauth_csrf') ?? randomToken(32);
    const consent: ConsentRequest = {
      exp: now() + CONSENT_TTL_SECONDS * 1000,
      csrf: await sha256Base64Url(csrf),
      cid: client.clientId,
      ru: redirectUri,
      cc: challenge,
      sc: scopes,
      ...(state !== undefined ? { st: state } : {}),
    };
    const redirect = new URL(redirectUri);
    audit({ event: 'oauth_consent', client: client.label, outcome: 'shown' });
    return new Response(
      consentPage({
        serverName: options.serverName,
        upstreamName: upstream.name,
        clientName: client.name,
        clientKind: client.kind,
        ...(client.kind === 'metadata_document' ? { clientHost: new URL(client.clientId).host } : {}),
        redirectHost: redirect.host,
        redirectIsLoopback: isLoopbackHost(redirect.hostname),
        scopeDescriptions: scopes.map((scope) => options.scopes[scope]!),
        formAction: PATHS.authorize,
        sealedRequest: await keyring.seal('consent', consent),
      }),
      { status: 200, headers: pageHeaders({ 'set-cookie': cookie('oauth_csrf', csrf, CONSENT_TTL_SECONDS) }) },
    );
  }

  // ── Authorization: the answer ───────────────────────────────────────────

  async function authorizeAnswer(request: Request): Promise<Response> {
    // The CSRF cookie is the real check. This one just refuses posts that say they came from another site.
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== 'null' && origin !== issuer) return page(403, 'This form was sent from another site.');
    const form = await readForm(request);
    const sealed = form?.get('request');
    const consent = sealed ? await keyring.open<ConsentRequest>('consent', sealed) : undefined;
    if (!consent || consent.exp <= now()) return page(400, 'This page has expired. Start again from your app.');
    const csrf = readCookie(request, 'oauth_csrf');
    if (!csrf || !timingSafeEqual(await sha256Base64Url(csrf), consent.csrf)) {
      audit({ event: 'oauth_consent', outcome: 'csrf_failed' });
      return page(403, 'We couldn’t confirm this request came from you. Start again from your app.');
    }
    const client = await registry.resolve(consent.cid);
    if (!client || !registry.allowsRedirect(client, consent.ru)) {
      return page(400, 'This app isn’t registered here, or its details couldn’t be loaded.');
    }
    if (form!.get('action') !== 'allow') {
      audit({ event: 'oauth_consent', client: client.label, outcome: 'denied' });
      return redirectToClient(consent.ru, {
        error: 'access_denied',
        error_description: 'The user declined.',
        state: consent.st,
      });
    }

    const upstreamState = randomToken(32);
    const stateKey = await sha256Base64Url(upstreamState);
    const binding = randomToken(32);
    const verifier = upstream.pkce === false ? undefined : randomToken(32);
    const pending: PendingFlow = {
      cid: client.clientId,
      label: client.label,
      ru: consent.ru,
      cc: consent.cc,
      sc: consent.sc,
      bind: await sha256Base64Url(binding),
      ...(consent.st !== undefined ? { st: consent.st } : {}),
      ...(verifier ? { ver: verifier } : {}),
    };
    await store.put(`pending:${stateKey}`, JSON.stringify(pending), PENDING_TTL_SECONDS);
    audit({ event: 'oauth_consent', client: client.label, outcome: 'allowed' });
    const location = upstreamAuthorizeUrl(upstream, {
      redirectUri: callbackUrl,
      state: upstreamState,
      scopes: consent.sc,
      ...(verifier ? { codeChallenge: await sha256Base64Url(verifier) } : {}),
    });
    return redirect(location, [cookie(flowCookie(stateKey), binding, PENDING_TTL_SECONDS)]);
  }

  // ── Back from the upstream sign-in ──────────────────────────────────────

  async function callback(request: Request, url: URL): Promise<Response> {
    const q = url.searchParams;
    const upstreamState = q.get('state');
    if (!upstreamState) return page(400, 'The sign-in answer is missing its state.');
    const stateKey = await sha256Base64Url(upstreamState);
    const raw = await store.take(`pending:${stateKey}`);
    if (!raw) return page(400, 'This sign-in has expired or was already used. Start again from your app.');
    const pending = JSON.parse(raw) as PendingFlow;
    const cookieName = flowCookie(stateKey);
    const clear = cookie(cookieName, '', 0);
    const binding = readCookie(request, cookieName);
    if (!binding || !timingSafeEqual(await sha256Base64Url(binding), pending.bind)) {
      audit({ event: 'oauth_sign_in', client: pending.label, outcome: 'browser_mismatch' });
      return page(403, 'This sign-in was started in another browser. Start again from your app.', [clear]);
    }
    const back = (params: Record<string, string | undefined>) =>
      redirectToClient(pending.ru, { ...params, state: pending.st }, [clear]);

    const upstreamError = q.get('error');
    if (upstreamError !== null) {
      audit({ event: 'oauth_sign_in', client: pending.label, outcome: 'upstream_error', detail: upstreamError.slice(0, 64) });
      return upstreamError === 'access_denied'
        ? back({ error: 'access_denied', error_description: 'The sign-in was cancelled.' })
        : back({ error: 'server_error', error_description: 'The sign-in failed upstream.' });
    }
    const code = q.get('code');
    if (!code) return back({ error: 'server_error', error_description: 'The sign-in answer had no code.' });

    let tokens: UpstreamTokens;
    try {
      tokens = await exchangeUpstreamCode(
        upstream,
        { code, redirectUri: callbackUrl, ...(pending.ver ? { codeVerifier: pending.ver } : {}) },
        now(),
      );
    } catch (error) {
      audit({ event: 'oauth_sign_in', client: pending.label, outcome: 'exchange_failed', detail: errorDetail(error) });
      return back({ error: 'server_error', error_description: 'The sign-in couldn’t be completed.' });
    }

    let account: OAuthAccount;
    try {
      account = checkAccount(await options.resolveAccount({ accessToken: tokens.accessToken, scopes: pending.sc }));
    } catch (error) {
      const rejected = isRejection(error);
      audit({
        event: 'oauth_sign_in',
        client: pending.label,
        outcome: rejected ? 'rejected' : 'account_lookup_failed',
        detail: errorDetail(error),
      });
      return rejected
        ? back({ error: 'access_denied', error_description: 'This account can’t use this server.' })
        : back({ error: 'server_error', error_description: 'The account couldn’t be checked.' });
    }

    const ourCode = randomToken(32);
    const record: CodeRecord = {
      cid: pending.cid,
      label: pending.label,
      ru: pending.ru,
      cc: pending.cc,
      sc: pending.sc,
      account,
      up: await keyring.seal('stored', tokens),
    };
    await store.put(`code:${await sha256Base64Url(ourCode)}`, JSON.stringify(record), CODE_TTL_SECONDS);
    audit({
      event: 'oauth_sign_in',
      client: pending.label,
      outcome: 'ok',
      user: account.userId,
      tenant: account.tenantId,
      role: account.role,
    });
    return back({ code: ourCode });
  }

  // ── Token endpoint ──────────────────────────────────────────────────────

  async function token(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (!form) return tokenError(400, 'invalid_request', 'Send the request as application/x-www-form-urlencoded.');
    const client = await authenticateClient(request, form);
    if (client instanceof Response) return client;
    const target = form.get('resource');
    if (target !== null && !isOurResource(target)) {
      return tokenError(400, 'invalid_target', 'This server only issues tokens for its own MCP endpoint.');
    }
    switch (form.get('grant_type')) {
      case 'authorization_code':
        return redeemCode(form, client);
      case 'refresh_token':
        return refresh(form, client);
      default:
        audit({ event: 'oauth_token', outcome: 'unsupported_grant_type' });
        return tokenError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
    }
  }

  async function redeemCode(form: URLSearchParams, clientId: string): Promise<Response> {
    const code = form.get('code');
    const verifier = form.get('code_verifier');
    if (!code || !verifier) return tokenError(400, 'invalid_request', 'Send code and code_verifier.');
    const raw = await store.take(`code:${await sha256Base64Url(code)}`);
    const record = raw ? (JSON.parse(raw) as CodeRecord) : undefined;
    const redirectUri = form.get('redirect_uri');
    if (
      !record ||
      record.cid !== clientId ||
      (redirectUri !== null && redirectUri !== record.ru) ||
      !(await verifyPkce(verifier, record.cc))
    ) {
      audit({ event: 'oauth_token', grant_type: 'authorization_code', outcome: 'invalid_grant' });
      return tokenError(400, 'invalid_grant', 'The code is invalid, expired, or already used.');
    }
    const tokens = await keyring.open<UpstreamTokens>('stored', record.up);
    if (!tokens) return tokenError(400, 'invalid_grant', 'The code is invalid, expired, or already used.');

    const grantId = randomToken(16);
    const secret = randomToken(32);
    const grant: GrantRecord = {
      cid: record.cid,
      label: record.label,
      sc: record.sc,
      account: record.account,
      up: record.up,
      rt: { cur: await sha256Base64Url(secret), at: now(), sealed: await keyring.seal('stored', secret) },
    };
    await store.put(`grant:${grantId}`, JSON.stringify(grant), refreshTtl);
    audit({
      event: 'oauth_token',
      grant_type: 'authorization_code',
      outcome: 'ok',
      client: record.label,
      user: record.account.userId,
      grant: grantId,
    });
    return tokenResponse(grantId, secret, grant.account, grant.label, tokens, grant.sc);
  }

  async function refresh(form: URLSearchParams, clientId: string): Promise<Response> {
    const match = REFRESH_TOKEN.exec(form.get('refresh_token') ?? '');
    if (!match) return invalidGrant('malformed');
    const grantId = match[1]!;
    const secretHash = await sha256Base64Url(match[2]!);
    const key = `grant:${grantId}`;
    const asked = form.get('scope');
    const deadline = now() + 10_000;
    let refreshUpstream = false;

    for (let attempt = 0; attempt < 50; attempt++) {
      let raw = await store.get(key);
      if (!raw) return invalidGrant('unknown');
      const grant = JSON.parse(raw) as GrantRecord;
      if (grant.cid !== clientId) return invalidGrant('wrong_client', { id: grantId, record: grant });
      const isCurrent = timingSafeEqual(secretHash, grant.rt.cur);
      const isPrevious = !isCurrent && grant.rt.prev !== undefined && timingSafeEqual(secretHash, grant.rt.prev);
      if (!isCurrent && !isPrevious) return invalidGrant('unknown_secret', { id: grantId, record: grant });
      if (isPrevious && now() - grant.rt.at > REFRESH_GRACE_MS) {
        // An old refresh token came back after its replacement was issued.
        // Someone may hold a copy, so the whole connection ends.
        await store.delete(key);
        return invalidGrant('reuse_detected', { id: grantId, record: grant });
      }
      if (grant.lease !== undefined && grant.lease > now()) {
        if (now() > deadline) break;
        await sleep(200);
        continue;
      }

      let scopes = grant.sc;
      if (asked !== null) {
        const wanted = asked.split(' ').filter((scope) => scope && scope !== 'offline_access');
        if (!wanted.every((scope) => grant.sc.includes(scope))) {
          return tokenError(400, 'invalid_scope', 'A refresh can only keep or narrow the scopes.');
        }
        if (wanted.length > 0) scopes = wanted;
      }
      let tokens = await keyring.open<UpstreamTokens>('stored', grant.up);
      if (!tokens) {
        await store.delete(key);
        return invalidGrant('unreadable');
      }

      if (isPrevious) {
        // A retry of a refresh that already went through: the same new refresh token again.
        const current = await keyring.open<string>('stored', grant.rt.sealed);
        if (!current) return invalidGrant('unreadable');
        audit({ event: 'oauth_token', grant_type: 'refresh_token', outcome: 'ok_retry', grant: grantId });
        return tokenResponse(grantId, current, grant.account, grant.label, tokens, scopes);
      }

      let next = grant;
      const expiring = tokens.expiresAt !== undefined && tokens.expiresAt - now() < UPSTREAM_REFRESH_MARGIN_MS;
      if (tokens.refreshToken && (refreshUpstream || expiring)) {
        const leasedRaw = JSON.stringify({ ...grant, lease: now() + LEASE_MS });
        if (!(await store.swap(key, raw, leasedRaw, refreshTtl))) continue;
        try {
          tokens = await refreshUpstreamTokens(upstream, tokens.refreshToken, now());
        } catch (error) {
          if (error instanceof UpstreamGrantError) {
            await store.delete(key);
            return invalidGrant('upstream_refused', { id: grantId, record: grant });
          }
          await store.swap(key, leasedRaw, raw, refreshTtl);
          audit({
            event: 'oauth_token',
            grant_type: 'refresh_token',
            outcome: 'upstream_failed',
            user: grant.account.userId,
            detail: errorDetail(error),
          });
          return tokenError(503, 'temporarily_unavailable', 'The upstream sign-in service didn’t answer. Try again.');
        }
        // Saved at once: the upstream may have replaced its refresh token, and the old one is gone.
        next = { ...withoutLease(grant), up: await keyring.seal('stored', tokens) };
        const nextRaw = JSON.stringify(next);
        if (!(await store.swap(key, leasedRaw, nextRaw, refreshTtl))) break;
        raw = nextRaw;
      } else if (refreshUpstream) {
        // The upstream refused the token and there's nothing to refresh it with.
        await store.delete(key);
        return invalidGrant('upstream_refused', { id: grantId, record: grant });
      }

      let account: OAuthAccount;
      try {
        account = checkAccount(await options.resolveAccount({ accessToken: tokens.accessToken, scopes }));
      } catch (error) {
        if (isUnauthorized(error) && !refreshUpstream && tokens.refreshToken && next === grant) {
          // The upstream token died early. Refresh it once and look again.
          refreshUpstream = true;
          continue;
        }
        if (isRejection(error)) {
          await store.delete(key);
          return invalidGrant('rejected', { id: grantId, record: grant });
        }
        audit({
          event: 'oauth_token',
          grant_type: 'refresh_token',
          outcome: 'account_lookup_failed',
          user: grant.account.userId,
          detail: errorDetail(error),
        });
        return tokenError(503, 'temporarily_unavailable', 'The account couldn’t be checked. Try again.');
      }
      if (account.userId !== grant.account.userId || account.tenantId !== grant.account.tenantId) {
        await store.delete(key);
        return invalidGrant('account_changed', { id: grantId, record: grant });
      }

      const secret = randomToken(32);
      const rotated: GrantRecord = {
        ...withoutLease(next),
        account,
        rt: {
          cur: await sha256Base64Url(secret),
          prev: grant.rt.cur,
          at: now(),
          sealed: await keyring.seal('stored', secret),
        },
      };
      if (!(await store.swap(key, raw, JSON.stringify(rotated), refreshTtl))) continue;
      audit({
        event: 'oauth_token',
        grant_type: 'refresh_token',
        outcome: 'ok',
        client: grant.label,
        user: account.userId,
        grant: grantId,
      });
      return tokenResponse(grantId, secret, account, grant.label, tokens, scopes);
    }
    return tokenError(503, 'temporarily_unavailable', 'The connection is busy. Try again.');
  }

  async function tokenResponse(
    grantId: string,
    secret: string,
    account: OAuthAccount,
    label: string,
    tokens: UpstreamTokens,
    scopes: readonly string[],
  ): Promise<Response> {
    const issuedAt = Math.floor(now() / 1000);
    let ttl = accessTtl;
    if (tokens.expiresAt !== undefined) ttl = Math.min(ttl, Math.floor((tokens.expiresAt - now()) / 1000) - 30);
    ttl = Math.max(ttl, 10);
    const claims: AccessTokenClaims = {
      iss: issuer,
      aud: resource,
      sub: account.userId,
      ten: account.tenantId,
      role: account.role,
      scope: scopes.join(' '),
      cid: label,
      gid: grantId,
      iat: issuedAt,
      exp: issuedAt + ttl,
      up: tokens.accessToken,
    };
    return json(200, {
      access_token: OAUTH_ACCESS_TOKEN_PREFIX + (await keyring.seal('access_token', claims)),
      token_type: 'Bearer',
      expires_in: ttl,
      refresh_token: `rt1.${grantId}.${secret}`,
      scope: scopes.join(' '),
    });
  }

  /** The client id behind a token or revocation request, or the error to send. */
  async function authenticateClient(request: Request, form: URLSearchParams): Promise<string | Response> {
    const basic = parseBasicAuth(request.headers.get('authorization'));
    const formId = form.get('client_id');
    if (basic && formId !== null && formId !== basic.id) {
      return tokenError(400, 'invalid_request', 'The client id in the body and the header differ.');
    }
    const clientId = basic?.id ?? formId;
    if (!clientId) return tokenError(401, 'invalid_client', 'Send client_id.');
    const expected = registry.secretSha256(clientId);
    if (expected !== undefined) {
      const secret = basic?.secret ?? form.get('client_secret');
      if (!secret || !timingSafeEqual(await sha256Hex(secret), expected)) {
        audit({ event: 'oauth_token', outcome: 'invalid_client', client: clientId });
        return tokenError(401, 'invalid_client', 'The client secret is wrong.', basic !== undefined);
      }
    }
    // Public clients have no secret to check; PKCE and the exact client id do the work.
    return clientId;
  }

  // ── Registration and revocation ─────────────────────────────────────────

  async function register(request: Request): Promise<Response> {
    if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return json(400, { error: 'invalid_client_metadata', error_description: 'Send the registration as JSON.' });
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(request));
    } catch {
      return json(400, { error: 'invalid_client_metadata', error_description: 'The registration isn’t valid JSON.' });
    }
    const result = await registry.register(body);
    if (!result.ok) {
      audit({ event: 'oauth_register', outcome: result.error });
      return json(400, { error: result.error, error_description: result.description });
    }
    audit({ event: 'oauth_register', outcome: 'ok' });
    return json(201, result.body);
  }

  async function revoke(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (!form) return tokenError(400, 'invalid_request', 'Send the request as application/x-www-form-urlencoded.');
    const client = await authenticateClient(request, form);
    if (client instanceof Response) return client;
    const presented = form.get('token') ?? '';
    let grantId: string | undefined;
    let secretHash: string | undefined;
    const refreshMatch = REFRESH_TOKEN.exec(presented);
    if (refreshMatch) {
      grantId = refreshMatch[1]!;
      secretHash = await sha256Base64Url(refreshMatch[2]!);
    } else {
      grantId = (await openAccessToken(presented))?.gid;
    }
    if (grantId) {
      const raw = await store.get(`grant:${grantId}`);
      const grant = raw ? (JSON.parse(raw) as GrantRecord) : undefined;
      const secretOk =
        secretHash === undefined ||
        (grant !== undefined &&
          (timingSafeEqual(secretHash, grant.rt.cur) ||
            (grant.rt.prev !== undefined && timingSafeEqual(secretHash, grant.rt.prev))));
      if (grant && grant.cid === client && secretOk) {
        await store.delete(`grant:${grantId}`);
        audit({ event: 'oauth_revoke', outcome: 'ok', grant: grantId });
      }
    }
    // RFC 7009: the answer is the same whether or not the token was known.
    return json(200, {});
  }

  // ── Access tokens ───────────────────────────────────────────────────────

  async function openAccessToken(token: string): Promise<AccessTokenClaims | undefined> {
    if (!token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) return undefined;
    const claims = await keyring.open<AccessTokenClaims>('access_token', token.slice(OAUTH_ACCESS_TOKEN_PREFIX.length));
    if (!claims || typeof claims.exp !== 'number' || typeof claims.up !== 'string') return undefined;
    return claims;
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  function pickScopes(raw: string | null): string[] {
    const asked = (raw ?? '').split(' ');
    const known = scopeNames.filter((scope) => asked.includes(scope));
    return known.length > 0 ? known : [...defaultScopes];
  }

  function isOurResource(value: string): boolean {
    try {
      const url = new URL(value);
      if (url.hash) return false;
      const canonical = url.origin + url.pathname.replace(/\/+$/, '') + url.search;
      // This origin serves one MCP endpoint, so a request for the origin means it too.
      return canonical === resource || canonical === issuer;
    } catch {
      return false;
    }
  }

  function redirectToClient(
    redirectUri: string,
    params: Record<string, string | undefined>,
    cookies: string[] = [],
  ): Response {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
    // RFC 9207: say who issued the answer, on success and on error alike.
    url.searchParams.set('iss', issuer);
    return redirect(url.href, cookies);
  }

  function cookie(name: string, value: string, maxAge: number): string {
    return `${cookiePrefix}${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`;
  }

  function readCookie(request: Request, name: string): string | undefined {
    const wanted = cookiePrefix + name;
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
      const [key, ...rest] = part.trim().split('=');
      const value = rest.join('=');
      if (key === wanted && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
    }
    return undefined;
  }

  /** Refuses a refresh with one audit line, which names the connection and the person when they're known. */
  function invalidGrant(reason: string, grant?: { id: string; record: GrantRecord }): Response {
    audit({
      event: 'oauth_token',
      grant_type: 'refresh_token',
      outcome: 'invalid_grant',
      reason,
      ...(grant ? { client: grant.record.label, user: grant.record.account.userId, grant: grant.id } : {}),
    });
    return tokenError(400, 'invalid_grant', 'Sign in again.');
  }

  return {
    issuer,
    resource,
    resourceMetadataUrl,

    async handle(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;
      const cors = path.startsWith('/.well-known/') || path === PATHS.token || path === PATHS.register || path === PATHS.revoke;
      if (method === 'OPTIONS' && cors) return preflight();

      if (path === PATHS.resourceMetadata || path === PATHS.resourceMetadata + resourcePath) {
        return method === 'GET' ? metadata(resourceMetadata()) : notAllowed('GET');
      }
      if (path === PATHS.serverMetadata) return method === 'GET' ? metadata(serverMetadata()) : notAllowed('GET');
      if (path === PATHS.authorize) {
        if (method === 'GET') return authorizePage(request, url);
        if (method === 'POST') return authorizeAnswer(request);
        return notAllowed('GET, POST');
      }
      if (path === PATHS.callback) return method === 'GET' ? callback(request, url) : notAllowed('GET');
      if (path === PATHS.token) return method === 'POST' ? token(request) : notAllowed('POST');
      if (path === PATHS.register && registry.dynamicRegistration) {
        return method === 'POST' ? register(request) : notAllowed('POST');
      }
      if (path === PATHS.revoke) return method === 'POST' ? revoke(request) : notAllowed('POST');
      return undefined;
    },

    async verifyAccessToken(token) {
      const claims = await openAccessToken(token);
      const nowSeconds = now() / 1000;
      if (!claims || claims.iss !== issuer || claims.aud !== resource) return undefined;
      if (claims.exp <= nowSeconds || claims.iat > nowSeconds + 60) return undefined;
      return {
        principal: { tenantId: claims.ten, role: claims.role, keyId: `oauth.${claims.gid}`, userId: claims.sub },
        upstreamToken: claims.up,
        scopes: claims.scope.split(' ').filter(Boolean),
        clientId: claims.cid,
        expiresAt: claims.exp,
      };
    },

    challenge(error) {
      const parts = [`resource_metadata="${resourceMetadataUrl}"`, `scope="${scopeNames.join(' ')}"`];
      if (error) parts.push(`error="${error.error}"`, `error_description="${error.description}"`);
      return `Bearer ${parts.join(', ')}`;
    },
  };
}

/** A refusal: the person isn't allowed, or the upstream turned their token away. */
function isRejection(error: unknown): boolean {
  return error instanceof AccountRejectedError || (error instanceof UpstreamHttpError && error.status === 403) || isUnauthorized(error);
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof UpstreamHttpError && error.status === 401;
}

function checkAccount(account: OAuthAccount): OAuthAccount {
  const ok = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 128;
  if (!ok(account.userId) || !ok(account.tenantId) || !ok(account.role)) {
    throw new Error('resolveAccount returned an incomplete account');
  }
  return { userId: account.userId, tenantId: account.tenantId, role: account.role };
}

function errorDetail(error: unknown): string {
  if (error instanceof UpstreamHttpError) return `upstream HTTP ${error.status}`;
  if (error instanceof Error) return error.message.slice(0, 200);
  return 'unknown';
}

function withoutLease(grant: GrantRecord): GrantRecord {
  const { lease: _lease, ...rest } = grant;
  return rest;
}

function flowCookie(stateKey: string): string {
  return `oauth_flow_${stateKey.slice(0, 16)}`;
}

function parseBasicAuth(header: string | null): { id: string; secret: string } | undefined {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header ?? '');
  if (!match) return undefined;
  try {
    const decoded = atob(match[1]!);
    const colon = decoded.indexOf(':');
    if (colon < 0) return undefined;
    return {
      id: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' ')),
      secret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' ')),
    };
  } catch {
    return undefined;
  }
}

async function readBody(request: Request): Promise<string> {
  return readLimited(new Response(request.body, { headers: request.headers }), MAX_BODY_BYTES);
}

async function readForm(request: Request): Promise<URLSearchParams | undefined> {
  const type = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('application/x-www-form-urlencoded')) return undefined;
  try {
    return new URLSearchParams(await readBody(request));
  } catch {
    return undefined;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      ...headers,
    },
  });
}

function tokenError(status: number, error: TokenErrorCode, description: string, basicChallenge = false): Response {
  return json(
    status,
    { error, error_description: description },
    basicChallenge ? { 'www-authenticate': 'Basic realm="oauth"' } : {},
  );
}

function metadata(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=300',
      'access-control-allow-origin': '*',
    },
  });
}

function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
      'access-control-max-age': '86400',
    },
  });
}

function notAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: { 'content-type': 'application/json', allow },
  });
}

function page(status: number, message: string, cookies: string[] = []): Response {
  const headers = pageHeaders();
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(errorPage(message), { status, headers });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status: 303, headers });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

