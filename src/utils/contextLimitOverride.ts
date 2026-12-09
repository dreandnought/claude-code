/**
 * Runtime-learned context limits, scoped per endpoint.
 *
 * Third-party OpenAI-compatible endpoints rarely expose their real input limit
 * through a capabilities API, so the only reliable source is the error they
 * return when a request is too large ("maximum context length is 131072
 * tokens", "Range of input length should be [1, 129024]", ...).
 *
 * When such an error arrives we remember the advertised limit and feed it back
 * into `getContextWindowForModel`, so the very next turn budgets against the
 * real value instead of the 200k default.
 *
 * Entries are keyed by `endpoint + model`: two vLLM instances serving the same
 * model name on different ports (or two gateways behind one host) must not
 * inherit each other's limit. The endpoint is normalized so a trailing slash
 * or an explicit default port hits the same entry, while a different path
 * stays separate.
 *
 * This module intentionally has zero imports so that both `utils/context.ts`
 * and `services/api/errors.ts` can depend on it without creating an import
 * cycle (see docs/features/custom-context-window.md). The endpoint resolver
 * and the disk store are injected by `utils/contextLimitRuntime.ts`.
 */

export type ContextLimitSource = 'error-limit' | 'provisional-413'

export type ObservedContextLimitEntry = {
  limit: number
  source: ContextLimitSource
  updatedAt: number
}

export type ObservedLimitStore = {
  read(endpoint: string, model: string): ObservedContextLimitEntry | undefined
  write(endpoint: string, model: string, entry: ObservedContextLimitEntry): void
  remove(endpoint: string, model: string): void
  clear(): void
}

const MIN_OBSERVED_LIMIT = 4_096
const MAX_OBSERVED_LIMIT = 20_000_000
/** Separator that cannot appear in a URL or a model id. */
const SCOPE_SEPARATOR = '\u0000'

const observedLimits = new Map<string, ObservedContextLimitEntry>()
/** Scopes already hydrated from the disk store (exact match, once each). */
const hydratedScopes = new Set<string>()

/** Normalize a model id so `foo[1m]` / `provider/foo` map to the same entry. */
export function normalizeContextModel(model: string): string {
  return model.trim().toLowerCase()
}

/**
 * Canonical form of an endpoint base URL: credentials, query and fragment are
 * dropped, the host is lowercased, an explicit default port is removed and
 * trailing slashes are trimmed. The path is preserved so two gateways behind
 * one host stay distinct.
 */
export function normalizeContextEndpoint(endpoint: string | undefined): string {
  const raw = (endpoint ?? '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    if (
      (url.protocol === 'http:' && url.port === '80') ||
      (url.protocol === 'https:' && url.port === '443')
    ) {
      url.port = ''
    }
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.protocol}//${url.host.toLowerCase()}${path}`
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase()
  }
}

export const DEFAULT_ANTHROPIC_ENDPOINT = 'https://api.anthropic.com'
export const DEFAULT_OPENAI_ENDPOINT = 'https://api.openai.com/v1'
export const DEFAULT_GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta'
export const DEFAULT_GROK_ENDPOINT = 'https://api.x.ai/v1'

function envTruthy(value: string | undefined): boolean {
  if (!value) return false
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim())
}

/**
 * Endpoint of the channel this process is talking to, derived from env only.
 * `utils/contextLimitRuntime.ts` replaces this with a settings-aware resolver
 * so a `modelType` in settings.json is honored too.
 */
export function resolveContextEndpointFromEnv(): string {
  if (envTruthy(process.env.CLAUDE_CODE_USE_OPENAI)) {
    return process.env.OPENAI_BASE_URL || DEFAULT_OPENAI_ENDPOINT
  }
  if (envTruthy(process.env.CLAUDE_CODE_USE_GEMINI)) {
    return process.env.GEMINI_BASE_URL || DEFAULT_GEMINI_ENDPOINT
  }
  if (envTruthy(process.env.CLAUDE_CODE_USE_GROK)) {
    return process.env.GROK_BASE_URL || DEFAULT_GROK_ENDPOINT
  }
  return process.env.ANTHROPIC_BASE_URL || DEFAULT_ANTHROPIC_ENDPOINT
}

let endpointResolver: () => string = resolveContextEndpointFromEnv
let limitStore: ObservedLimitStore | null = null

export function setContextEndpointResolver(
  resolver: (() => string) | null,
): void {
  endpointResolver = resolver ?? resolveContextEndpointFromEnv
}

export function setObservedLimitStore(store: ObservedLimitStore | null): void {
  limitStore = store
}

export function resolveContextEndpoint(override?: string): string {
  return normalizeContextEndpoint(override ?? endpointResolver())
}

export function buildContextScopeKey(
  endpoint: string | undefined,
  model: string,
): string {
  return `${resolveContextEndpoint(endpoint)}${SCOPE_SEPARATOR}${normalizeContextModel(model)}`
}

function isValidLimit(limit: unknown): limit is number {
  return (
    typeof limit === 'number' &&
    Number.isFinite(limit) &&
    Math.floor(limit) >= MIN_OBSERVED_LIMIT &&
    Math.floor(limit) <= MAX_OBSERVED_LIMIT
  )
}

function hydrate(endpoint: string, model: string, key: string): void {
  if (hydratedScopes.has(key)) return
  hydratedScopes.add(key)
  const persisted = limitStore?.read(endpoint, model)
  if (!persisted || !isValidLimit(persisted.limit)) return
  const existing = observedLimits.get(key)
  if (existing === undefined || persisted.limit < existing.limit) {
    observedLimits.set(key, {
      limit: Math.floor(persisted.limit),
      source:
        persisted.source === 'provisional-413'
          ? 'provisional-413'
          : 'error-limit',
      updatedAt:
        typeof persisted.updatedAt === 'number' &&
        Number.isFinite(persisted.updatedAt)
          ? persisted.updatedAt
          : 0,
    })
  }
}

/**
 * Record a limit observed from a provider error. Values outside a sane range
 * are ignored (some providers echo the requested token count instead of the
 * limit).
 */
export function recordObservedContextLimit(
  model: string,
  limit: number,
  options?: { endpoint?: string; source?: ContextLimitSource },
): void {
  if (!model) return
  if (!Number.isFinite(limit)) return
  const value = Math.floor(limit)
  if (value < MIN_OBSERVED_LIMIT || value > MAX_OBSERVED_LIMIT) return
  const endpoint = resolveContextEndpoint(options?.endpoint)
  const key = `${endpoint}${SCOPE_SEPARATOR}${normalizeContextModel(model)}`
  hydrate(endpoint, model, key)
  const existing = observedLimits.get(key)
  // Keep the most restrictive observation: an endpoint that reported a lower
  // limit must never be budgeted against a higher one.
  if (existing !== undefined && value >= existing.limit) return
  const entry: ObservedContextLimitEntry = {
    limit: value,
    source: options?.source ?? 'error-limit',
    updatedAt: Date.now(),
  }
  observedLimits.set(key, entry)
  limitStore?.write(endpoint, model, entry)
}

/** Returns the smallest limit observed for this endpoint + model, if any. */
export function getObservedContextLimit(
  model: string,
  endpoint?: string,
): number | undefined {
  if (!model) return undefined
  const resolved = resolveContextEndpoint(endpoint)
  const key = `${resolved}${SCOPE_SEPARATOR}${normalizeContextModel(model)}`
  hydrate(resolved, model, key)
  return observedLimits.get(key)?.limit
}

export function getObservedContextLimitEntry(
  model: string,
  endpoint?: string,
): ObservedContextLimitEntry | undefined {
  if (!model) return undefined
  const resolved = resolveContextEndpoint(endpoint)
  const key = `${resolved}${SCOPE_SEPARATOR}${normalizeContextModel(model)}`
  hydrate(resolved, model, key)
  return observedLimits.get(key)
}

/** Everything currently in memory, for diagnostics and tests. */
export function listObservedContextLimits(): Array<{
  endpoint: string
  model: string
  limit: number
  source: ContextLimitSource
  updatedAt: number
}> {
  const out: Array<{
    endpoint: string
    model: string
    limit: number
    source: ContextLimitSource
    updatedAt: number
  }> = []
  for (const [key, entry] of observedLimits) {
    const separatorIndex = key.indexOf(SCOPE_SEPARATOR)
    out.push({
      endpoint: key.slice(0, separatorIndex),
      model: key.slice(separatorIndex + 1),
      limit: entry.limit,
      source: entry.source,
      updatedAt: entry.updatedAt,
    })
  }
  return out
}

/** Clear one endpoint + model scope from memory and from the disk store. */
export function clearObservedContextLimitForScope(
  model: string,
  endpoint?: string,
): void {
  if (!model) return
  const resolved = resolveContextEndpoint(endpoint)
  const key = `${resolved}${SCOPE_SEPARATOR}${normalizeContextModel(model)}`
  observedLimits.delete(key)
  hydratedScopes.add(key)
  limitStore?.remove(resolved, model)
}

/** Test hook: forget in-memory state only, as a process restart would. */
export function resetObservedContextLimitsMemory(): void {
  observedLimits.clear()
  hydratedScopes.clear()
}

/** Test hook / `--all`: drop every scope, in memory and on disk. */
export function clearObservedContextLimits(): void {
  observedLimits.clear()
  hydratedScopes.clear()
  limitStore?.clear()
}
