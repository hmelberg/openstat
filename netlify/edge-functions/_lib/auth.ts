// Shared request gate for the AI edge functions (kode-svar, dm-vurder,
// tolk-resultat). Consolidates what was ~40 lines of copy-pasted auth /
// rate-limit / body-guard logic in each handler, and fixes several issues the
// duplicated version had:
//   - rate-limit runs BEFORE the (network) Anvil validation, so an attacker
//     can no longer amplify requests against the free-tier Anvil app;
//   - the shared-token comparison is constant-time;
//   - the Anvil call has a timeout (no hung isolates);
//   - positive validations are cached briefly in-isolate (fewer Anvil calls);
//   - the spoofable x-forwarded-for fallback for the client IP is dropped
//     (only the platform-set x-nf-client-connection-ip is trusted).
import { checkRateLimit as defaultCheckRateLimit } from "./rate-limit.ts";

const ANVIL_DEFAULT_URL = "https://mdataapi.anvil.app/_/api/auth/me";
const AUTH_CACHE_TTL_MS = 5 * 60 * 1000; // positive-validation cache lifetime
const ANVIL_TIMEOUT_MS = 4000;

// In-isolate positive-auth cache: token -> expiry epoch ms. Deliberately not
// persisted (no token material written to Blobs); a cold isolate just
// re-validates. A revoked token keeps working for at most AUTH_CACHE_TTL_MS.
const _authCache = new Map<string, number>();

/** Constant-time string comparison (no early return on first mismatch). */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Client IP for rate limiting. On Netlify, x-nf-client-connection-ip is set by
 * the platform and cannot be forged by the client; x-forwarded-for can, so we
 * do NOT fall back to it (that fallback let a client spoof its IP to dodge the
 * per-IP limit).
 */
export interface IpContext {
  ip?: string;
}

export function clientIp(request: Request, context?: IpContext): string {
  return (context?.ip ?? "") || (request.headers.get("x-nf-client-connection-ip") ?? "");
}

/**
 * BYOK: user-supplied Anthropic key from the X-Anthropic-Key header. Only a
 * well-formed key (sk-ant-…, sane charset, ≤250 chars) counts; anything else
 * is treated as absent so the normal token path (and its 401) applies.
 * The value must never be logged or cached.
 */
export function extractByokKey(request: Request): string | null {
  const raw = (request.headers.get("x-anthropic-key") ?? "").trim();
  if (raw.length === 0 || raw.length > 250) return null;
  return /^sk-ant-[A-Za-z0-9_-]+$/.test(raw) ? raw : null;
}

/**
 * Custom-provider key from the X-Llm-Key header (spec 2026-07-23-llm-provider-
 * tiers A1). Format-agnostic (providers differ) but sane: printable ASCII,
 * 8–250 chars. Same BYOK trust position as extractByokKey: the user brings
 * their own credentials and billing. Never logged or cached.
 */
export function extractLlmKey(request: Request): string | null {
  const raw = (request.headers.get("x-llm-key") ?? "").trim();
  if (raw.length < 8 || raw.length > 250) return null;
  return /^[\x21-\x7E]+$/.test(raw) ? raw : null;
}

/**
 * Map an upstream Anthropic failure to a client response. With BYOK, a 401
 * from Anthropic means the user's own key is invalid — surface that directly
 * instead of a generic 502 (the anthropic.ts helpers throw
 * `Error("Anthropic API error <status>")`).
 */
export function upstreamErrorResponse(e: unknown, byokKey: string | null): Response {
  if (byokKey && String(e).includes("Anthropic API error 401")) {
    return new Response("Ugyldig Anthropic-nøkkel", { status: 401 });
  }
  return new Response(`Upstream error: ${e}`, { status: 502 });
}

export interface GateOptions {
  endpoint: string;
  maxBodyBytes: number;
  allowedMethods?: string[];
  /**
   * Accept a well-formed X-Anthropic-Key in place of token/admin auth — only
   * for endpoints that forward the key to Anthropic, which validates it.
   * Never set this on endpoints that don't consume the key (they would
   * become effectively anonymous). Same invariant applies to `allowLlmKey`
   * below: only set either flag on an endpoint that actually forwards the
   * corresponding key to an upstream that validates it.
   */
  allowByok?: boolean;
  /**
   * Accept a well-formed X-Llm-Key in place of token/admin auth — only for
   * endpoints that require AND consume a full custom-provider config
   * (currently svar and tolk-resultat). Unlike allowByok, an X-Llm-Key
   * alone proves nothing (it's provider-agnostic and never validated by this
   * gate) — the handler MUST additionally reject any X-Llm-Key-authenticated
   * request that lacks a complete parsed `provider` body, or it would fall
   * through to the server's own env-configured API key as an anonymous
   * bypass. Never set this on an endpoint that doesn't perform that check.
   */
  allowLlmKey?: boolean;
}

export interface GateDeps {
  sharedToken?: string;
  checkRateLimit: (
    endpoint: string,
    ip: string,
  ) => Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  validateToken: (token: string) => Promise<boolean>;
  now: () => number;
  cache: Map<string, number>;
}

interface BaseCheckResult {
  presentedToken: string;
  failure: Response | null;
}

/**
 * Steps 1-4 shared by runGate and runAdminGate: token presence, method check,
 * content-length cap, and rate limit (in that order, before any expensive
 * validation). Returns the extracted token plus a short-circuit Response when
 * one of the checks fails, or `failure: null` when the caller should proceed
 * to its own auth step.
 */
async function runBaseChecks(
  request: Request,
  opts: GateOptions,
  checkRateLimit: GateDeps["checkRateLimit"],
  requireToken = true,
  context?: IpContext,
): Promise<BaseCheckResult> {
  // 1. token presence (free) — skipped for BYOK requests, which carry the
  // user's own Anthropic key instead of an account token.
  const authHeader = request.headers.get("authorization") ?? "";
  const presentedToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";
  if (!presentedToken && requireToken) {
    return {
      presentedToken,
      failure: new Response("Unauthorized: missing token", { status: 401 }),
    };
  }

  // 2. method (free)
  const allowed = opts.allowedMethods ?? ["POST"];
  if (!allowed.includes(request.method)) {
    return {
      presentedToken,
      failure: new Response("Method not allowed", { status: 405 }),
    };
  }

  // 3. content-length guard (free)
  const contentLength = parseInt(
    request.headers.get("content-length") ?? "0",
    10,
  );
  if (contentLength > opts.maxBodyBytes) {
    return {
      presentedToken,
      failure: new Response("Payload too large", { status: 413 }),
    };
  }

  // 4. rate-limit BEFORE the expensive Anvil validation (no amplification)
  const rate = await checkRateLimit(opts.endpoint, clientIp(request, context));
  if (!rate.allowed) {
    return {
      presentedToken,
      failure: new Response("Rate limited", {
        status: 429,
        headers: { "Retry-After": String(rate.retryAfterSeconds) },
      }),
    };
  }

  return { presentedToken, failure: null };
}

/**
 * Read and parse a JSON body, aborting once more than maxBytes have arrived.
 * The content-length guard in runBaseChecks only sees the header — a chunked
 * body (no content-length) would otherwise be buffered in full by
 * request.json(). Returns null on oversize or invalid JSON; `tooLarge` tells
 * the caller which status to send.
 */
export async function readJsonCapped(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; tooLarge: boolean }> {
  if (!request.body) return { ok: false, tooLarge: false };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, tooLarge: true };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

/**
 * Core gate logic with injected dependencies (testable). Returns a Response to
 * short-circuit the request, or null when the caller should proceed.
 */
export async function runGate(
  request: Request,
  opts: GateOptions,
  deps: GateDeps,
  context?: IpContext,
): Promise<Response | null> {
  const byokKey = opts.allowByok ? extractByokKey(request) : null;
  const llmKey = opts.allowLlmKey ? extractLlmKey(request) : null;
  const { presentedToken, failure } = await runBaseChecks(
    request,
    opts,
    deps.checkRateLimit,
    /* requireToken */ byokKey === null && llmKey === null, context,
  );
  if (failure) return failure;

  // BYOK: the user's own credentials (Anthropic-nøkkel eller komplett
  // leverandørkonfig) replace account auth. Method, body and rate-limit
  // checks above still ran; the handler uses the key upstream. Deliberate
  // server-side precedence: when both a valid BYOK/llm-key header and a
  // Bearer token are present, BYOK/llm-key wins and the token is never
  // validated.
  if (byokKey !== null || llmKey !== null) return null;

  // 5. auth: cheap shared-token (constant-time) -> positive cache -> Anvil
  const now = deps.now();
  let authenticated = false;
  if (deps.sharedToken && timingSafeEqual(presentedToken, deps.sharedToken)) {
    authenticated = true;
  }
  if (!authenticated) {
    const exp = deps.cache.get(presentedToken);
    if (exp && exp > now) authenticated = true;
    else if (exp) deps.cache.delete(presentedToken);
  }
  if (!authenticated && await deps.validateToken(presentedToken)) {
    authenticated = true;
    deps.cache.set(presentedToken, now + AUTH_CACHE_TTL_MS);
  }
  if (!authenticated) {
    return new Response("Unauthorized", { status: 401 });
  }

  return null;
}

/**
 * Anvil login is open to any email (magic link); a non-whitelisted email gets
 * category "free". Being logged in is therefore NOT enough to spend our LLM
 * key: require admin/superuser, or a non-free category that hasn't expired.
 * Mirrors microdata-api server_code/llm_access.py.
 */
export function userHasAiAccess(user: unknown, now: number = Date.now()): boolean {
  if (!user || typeof user !== "object") return false;
  const u = user as Record<string, unknown>;
  if (u.is_admin === true || u.is_superuser === true) return true;
  const cat = typeof u.category === "string" ? u.category : "";
  if (cat === "" || cat === "free") return false;
  if (typeof u.expires_at === "string" && u.expires_at) {
    const t = Date.parse(u.expires_at);
    if (!Number.isNaN(t) && t <= now) return false;
  }
  return true;
}

/** Build an Anvil /auth/me validator with an abort timeout. */
export function makeAnvilValidator(
  anvilUrl: string,
  timeoutMs: number = ANVIL_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): (token: string) => Promise<boolean> {
  return async (token: string): Promise<boolean> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(anvilUrl, {
        method: "GET",
        headers: { "Authorization": `Bearer ${token}` },
        signal: ctrl.signal,
      });
      if (!resp.ok) return false;
      const data = await resp.json();
      // /auth/me returns { principal_kind, user, ... }. Accept a user with AI
      // access (see userHasAiAccess — login itself is open to any email) or
      // a service token. An
      // "anonymous" principal is NOT authenticated (same rule as
      // makeAnvilUserFetcher).
      return !!(data &&
        (userHasAiAccess(data.user) || data.principal_kind === "service_token"));
    } catch (_e) {
      // network error / timeout -> treat as unauthorized rather than crashing
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Env-wired gate used by the handlers. */
export function gate(request: Request, opts: GateOptions, context?: IpContext): Promise<Response | null> {
  const anvilUrl = Deno.env.get("M2PY_ANVIL_VALIDATE_URL") ?? ANVIL_DEFAULT_URL;
  return runGate(request, opts, {
    sharedToken: Deno.env.get("M2PY_ACCESS_TOKEN") ?? undefined,
    checkRateLimit: defaultCheckRateLimit,
    validateToken: makeAnvilValidator(anvilUrl),
    now: () => Date.now(),
    cache: _authCache,
  }, context);
}

export interface UserInfo {
  ok: boolean;
  isAdmin: boolean;
}

/** Like makeAnvilValidator, but returns the user's admin flag too. */
export function makeAnvilUserFetcher(
  anvilUrl: string,
  timeoutMs: number = ANVIL_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): (token: string) => Promise<UserInfo> {
  return async (token: string): Promise<UserInfo> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(anvilUrl, {
        method: "GET",
        headers: { "Authorization": `Bearer ${token}` },
        signal: ctrl.signal,
      });
      if (!resp.ok) return { ok: false, isAdmin: false };
      const data = await resp.json();
      const ok = !!(data && (userHasAiAccess(data.user) || data.principal_kind === "service_token"));
      const isAdmin = !!(data && data.user && data.user.is_admin === true);
      return { ok, isAdmin };
    } catch (_e) {
      return { ok: false, isAdmin: false };
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface AdminGateDeps {
  sharedToken?: string;
  checkRateLimit: GateDeps["checkRateLimit"];
  fetchUser: (token: string) => Promise<UserInfo>;
  now: () => number;
  cache: Map<string, { exp: number; isAdmin: boolean }>;
}

const _adminCache = new Map<string, { exp: number; isAdmin: boolean }>();

/** Gate + admin requirement (svar, hent). Shared token counts as admin. */
export async function runAdminGate(
  request: Request,
  opts: GateOptions,
  deps: AdminGateDeps,
  context?: IpContext,
): Promise<Response | null> {
  const byokKey = opts.allowByok ? extractByokKey(request) : null;
  const llmKey = opts.allowLlmKey ? extractLlmKey(request) : null;
  const { presentedToken, failure } = await runBaseChecks(
    request,
    opts,
    deps.checkRateLimit,
    /* requireToken */ byokKey === null && llmKey === null, context,
  );
  if (failure) return failure;

  // BYOK: the user's own credentials (Anthropic-nøkkel eller komplett
  // leverandørkonfig) replace account auth. Method, body and rate-limit
  // checks above still ran; the handler uses the key upstream.
  if (byokKey !== null || llmKey !== null) return null;

  const now = deps.now();
  let info: UserInfo | null = null;
  if (deps.sharedToken && timingSafeEqual(presentedToken, deps.sharedToken)) {
    info = { ok: true, isAdmin: true };
  }
  if (!info) {
    const hit = deps.cache.get(presentedToken);
    if (hit && hit.exp > now) info = { ok: true, isAdmin: hit.isAdmin };
    else if (hit) deps.cache.delete(presentedToken);
  }
  if (!info) {
    const fetched = await deps.fetchUser(presentedToken);
    if (fetched.ok) {
      deps.cache.set(presentedToken, { exp: now + AUTH_CACHE_TTL_MS, isAdmin: fetched.isAdmin });
      info = fetched;
    }
  }
  if (!info?.ok) return new Response("Unauthorized", { status: 401 });
  if (!info.isAdmin) return new Response("Forbudt: krever admin", { status: 403 });
  return null;
}

/** Env-wired admin gate used by svar and hent. */
export function adminGate(request: Request, opts: GateOptions, context?: IpContext): Promise<Response | null> {
  const anvilUrl = Deno.env.get("M2PY_ANVIL_VALIDATE_URL") ?? ANVIL_DEFAULT_URL;
  return runAdminGate(request, opts, {
    sharedToken: Deno.env.get("M2PY_ACCESS_TOKEN") ?? undefined,
    checkRateLimit: defaultCheckRateLimit,
    fetchUser: makeAnvilUserFetcher(anvilUrl),
    now: () => Date.now(),
    cache: _adminCache,
  }, context);
}
