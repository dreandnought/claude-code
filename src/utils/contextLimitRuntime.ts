/**
 * Wiring for the observed-context-limit table.
 *
 * `contextLimitOverride.ts` stays import-free so both `utils/context.ts` and
 * `services/api/errors.ts` can depend on it. This module supplies the two
 * things that module deliberately does not import:
 *
 * 1. a settings-aware endpoint resolver (a `modelType` in settings.json
 *    selects the channel even when no `CLAUDE_CODE_USE_*` env var is set);
 * 2. the disk store that keeps learned limits across restarts.
 *
 * Learned limits are stored per project under the existing cache dir in
 * `context-limits.json`. Writes go through a temp file plus rename so a crash
 * never leaves a half-written file, and a scope is hydrated from disk only
 * when it is actually read — an endpoint this session never talks to never
 * re-enters memory.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { dirname, join } from 'path'
import { CACHE_PATHS } from './cachePaths.js'
import {
  type ContextLimitSource,
  DEFAULT_GEMINI_ENDPOINT,
  DEFAULT_GROK_ENDPOINT,
  DEFAULT_OPENAI_ENDPOINT,
  normalizeContextEndpoint,
  normalizeContextModel,
  type ObservedContextLimitEntry,
  type ObservedLimitStore,
  resolveContextEndpointFromEnv,
  setContextEndpointResolver,
  setObservedLimitStore,
} from './contextLimitOverride.js'
import { getSessionSettingsCache } from './settings/settingsCache.js'

const FILE_NAME = 'context-limits.json'
const FILE_VERSION = 1
const MIN_LIMIT = 4_096
const MAX_LIMIT = 20_000_000

type PersistedEntry = {
  endpoint: string
  model: string
  limit: number
  source: ContextLimitSource
  updatedAt: number
}

type PersistedFile = {
  version: number
  entries: PersistedEntry[]
}

function isPersistedEntry(value: unknown): value is PersistedEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  if (typeof entry.endpoint !== 'string') return false
  if (typeof entry.model !== 'string') return false
  if (typeof entry.limit !== 'number' || !Number.isFinite(entry.limit)) {
    return false
  }
  const limit = Math.floor(entry.limit)
  if (limit < MIN_LIMIT || limit > MAX_LIMIT) return false
  return true
}

export function getContextLimitsFilePath(): string {
  return join(CACHE_PATHS.baseLogs(), FILE_NAME)
}

function readFile(filePath: string): PersistedEntry[] {
  try {
    if (!existsSync(filePath)) return []
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'))
    if (!parsed || typeof parsed !== 'object') return []
    const entries = (parsed as PersistedFile).entries
    if (!Array.isArray(entries)) return []
    // Corrupted or out-of-range rows never reach memory.
    return entries.filter(isPersistedEntry)
  } catch {
    return []
  }
}

function writeFile(filePath: string, entries: PersistedEntry[]): void {
  const payload: PersistedFile = { version: FILE_VERSION, entries }
  const tmp = `${filePath}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(tmp, JSON.stringify(payload, null, 2))
    renameSync(tmp, filePath)
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // Nothing to clean up.
    }
  }
}

export function createDiskObservedLimitStore(
  filePath: string = getContextLimitsFilePath(),
): ObservedLimitStore {
  return {
    read(endpoint, model) {
      const wantedEndpoint = normalizeContextEndpoint(endpoint)
      const wantedModel = normalizeContextModel(model)
      const match = readFile(filePath).find(
        entry =>
          normalizeContextEndpoint(entry.endpoint) === wantedEndpoint &&
          normalizeContextModel(entry.model) === wantedModel,
      )
      if (!match) return undefined
      return {
        limit: Math.floor(match.limit),
        source:
          match.source === 'provisional-413'
            ? 'provisional-413'
            : 'error-limit',
        updatedAt:
          typeof match.updatedAt === 'number' &&
          Number.isFinite(match.updatedAt)
            ? match.updatedAt
            : 0,
      }
    },
    write(endpoint, model, entry) {
      const wantedEndpoint = normalizeContextEndpoint(endpoint)
      const wantedModel = normalizeContextModel(model)
      const entries = readFile(filePath).filter(
        existing =>
          !(
            normalizeContextEndpoint(existing.endpoint) === wantedEndpoint &&
            normalizeContextModel(existing.model) === wantedModel
          ),
      )
      entries.push({
        endpoint: wantedEndpoint,
        model: wantedModel,
        limit: entry.limit,
        source: entry.source,
        updatedAt: entry.updatedAt,
      })
      writeFile(filePath, entries)
    },
    remove(endpoint, model) {
      const wantedEndpoint = normalizeContextEndpoint(endpoint)
      const wantedModel = normalizeContextModel(model)
      const entries = readFile(filePath)
      const kept = entries.filter(
        existing =>
          !(
            normalizeContextEndpoint(existing.endpoint) === wantedEndpoint &&
            normalizeContextModel(existing.model) === wantedModel
          ),
      )
      if (kept.length === entries.length) return
      writeFile(filePath, kept)
    },
    clear() {
      try {
        rmSync(filePath, { force: true })
      } catch {
        // Nothing to clean up.
      }
    },
  }
}

/**
 * Endpoint the current session talks to, honoring a `modelType` declared in
 * settings.json (which selects the channel without any env var).
 */
export function resolveCurrentContextEndpoint(): string {
  const modelType = getSessionSettingsCache()?.settings?.modelType
  if (modelType === 'openai') {
    return process.env.OPENAI_BASE_URL || DEFAULT_OPENAI_ENDPOINT
  }
  if (modelType === 'gemini') {
    return process.env.GEMINI_BASE_URL || DEFAULT_GEMINI_ENDPOINT
  }
  if (modelType === 'grok') {
    return process.env.GROK_BASE_URL || DEFAULT_GROK_ENDPOINT
  }
  return resolveContextEndpointFromEnv()
}

let installed = false

/**
 * Idempotent. Installs the settings-aware resolver and, outside tests, the
 * disk store. Tests install their own store so no unit test writes into the
 * user's cache directory.
 */
export function installContextLimitRuntime(options?: {
  store?: ObservedLimitStore | null
}): void {
  setContextEndpointResolver(resolveCurrentContextEndpoint)
  if (options && 'store' in options) {
    setObservedLimitStore(options.store ?? null)
    installed = true
    return
  }
  if (installed) return
  installed = true
  if (process.env.NODE_ENV === 'test') return
  if (process.env.CLAUDE_CODE_PERSIST_CONTEXT_LIMITS === '0') return
  setObservedLimitStore(createDiskObservedLimitStore())
}

installContextLimitRuntime()
