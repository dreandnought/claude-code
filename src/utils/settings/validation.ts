import type { ConfigScope } from 'src/services/mcp/types.js'
import type { ZodError, ZodIssue } from 'zod/v4'
import { jsonParse } from '../slowOperations.js'
import { plural } from '../stringUtils.js'
import { validatePermissionRule } from './permissionValidation.js'
import { generateSettingsJSONSchema } from './schemaOutput.js'
import type { SettingsJson } from './types.js'
import { SettingsSchema } from './types.js'
import { getValidationTip } from './validationTips.js'

/**
 * Helper type guards for specific Zod v4 issue types
 * In v4, issue types have different structures than v3
 */
function isInvalidTypeIssue(issue: ZodIssue): issue is ZodIssue & {
  code: 'invalid_type'
  expected: string
  input: unknown
} {
  return issue.code === 'invalid_type'
}

function isInvalidValueIssue(issue: ZodIssue): issue is ZodIssue & {
  code: 'invalid_value'
  values: unknown[]
  input: unknown
} {
  return issue.code === 'invalid_value'
}

function isUnrecognizedKeysIssue(
  issue: ZodIssue,
): issue is ZodIssue & { code: 'unrecognized_keys'; keys: string[] } {
  return issue.code === 'unrecognized_keys'
}

function isTooSmallIssue(issue: ZodIssue): issue is ZodIssue & {
  code: 'too_small'
  minimum: number | bigint
  origin: string
} {
  return issue.code === 'too_small'
}

/** Field path in dot notation (e.g., "permissions.defaultMode", "env.DEBUG") */
export type FieldPath = string

export type ValidationError = {
  /** Relative file path */
  file?: string
  /** Field path in dot notation */
  path: FieldPath
  /** Human-readable error message */
  message: string
  /** Expected value or type */
  expected?: string
  /** The actual invalid value that was provided */
  invalidValue?: unknown
  /** Suggestion for fixing the error */
  suggestion?: string
  /** Link to relevant documentation */
  docLink?: string
  /** MCP-specific metadata - only present for MCP configuration errors */
  mcpErrorMetadata?: {
    /** Which configuration scope this error came from */
    scope: ConfigScope
    /** The server name if error is specific to a server */
    serverName?: string
    /** Severity of the error */
    severity?: 'fatal' | 'warning'
  }
}

export type SettingsWithErrors = {
  settings: SettingsJson
  errors: ValidationError[]
}

/**
 * Format a Zod validation error into human-readable validation errors
 */
/**
 * Get the type string for an unknown value (for error messages)
 */
function getReceivedType(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function extractReceivedFromMessage(msg: string): string | undefined {
  const match = msg.match(/received (\w+)/)
  return match ? match[1] : undefined
}

export function formatZodError(
  error: ZodError,
  filePath: string,
): ValidationError[] {
  return error.issues.map((issue): ValidationError => {
    const path = issue.path.map(String).join('.')
    let message = issue.message
    let expected: string | undefined

    let enumValues: string[] | undefined
    let expectedValue: string | undefined
    let receivedValue: unknown
    let invalidValue: unknown

    if (isInvalidValueIssue(issue)) {
      enumValues = issue.values.map(v => String(v))
      expectedValue = enumValues.join(' | ')
      receivedValue = undefined
      invalidValue = undefined
    } else if (isInvalidTypeIssue(issue)) {
      expectedValue = issue.expected
      const receivedType = extractReceivedFromMessage(issue.message)
      receivedValue = receivedType ?? getReceivedType(issue.input)
      invalidValue = receivedType ?? getReceivedType(issue.input)
    } else if (isTooSmallIssue(issue)) {
      expectedValue = String(issue.minimum)
    } else if (issue.code === 'custom' && 'params' in issue) {
      const params = issue.params as { received?: unknown }
      receivedValue = params.received
      invalidValue = receivedValue
    }

    const tip = getValidationTip({
      path,
      code: issue.code,
      expected: expectedValue,
      received: receivedValue,
      enumValues,
      message: issue.message,
      value: receivedValue,
    })

    if (isInvalidValueIssue(issue)) {
      expected = enumValues?.map(v => `"${v}"`).join(', ')
      message = `Invalid value. Expected one of: ${expected}`
    } else if (isInvalidTypeIssue(issue)) {
      const receivedType =
        extractReceivedFromMessage(issue.message) ??
        getReceivedType(issue.input)
      if (
        issue.expected === 'object' &&
        receivedType === 'null' &&
        path === ''
      ) {
        message = 'Invalid or malformed JSON'
      } else {
        message = `Expected ${issue.expected}, but received ${receivedType}`
      }
    } else if (isUnrecognizedKeysIssue(issue)) {
      const keys = issue.keys.join(', ')
      message = `Unrecognized ${plural(issue.keys.length, 'field')}: ${keys}`
    } else if (isTooSmallIssue(issue)) {
      message = `Number must be greater than or equal to ${issue.minimum}`
      expected = String(issue.minimum)
    }

    return {
      file: filePath,
      path,
      message,
      expected,
      invalidValue,
      suggestion: tip?.suggestion,
      docLink: tip?.docLink,
    }
  })
}

/**
 * Validates that settings file content conforms to the SettingsSchema.
 * This is used during file edits to ensure the resulting file is valid.
 */
export function validateSettingsFileContent(content: string):
  | {
      isValid: true
    }
  | {
      isValid: false
      error: string
      fullSchema: string
    } {
  try {
    // Parse the JSON first
    const jsonData = jsonParse(content)

    // Validate against SettingsSchema in strict mode
    const result = SettingsSchema().strict().safeParse(jsonData)

    if (result.success) {
      return { isValid: true }
    }

    // Format the validation error in a helpful way
    const errors = formatZodError(result.error, 'settings')
    const errorMessage =
      'Settings validation failed:\n' +
      errors.map(err => `- ${err.path}: ${err.message}`).join('\n')

    return {
      isValid: false,
      error: errorMessage,
      fullSchema: generateSettingsJSONSchema(),
    }
  } catch (parseError) {
    return {
      isValid: false,
      error: `Invalid JSON: ${parseError instanceof Error ? parseError.message : 'Unknown parsing error'}`,
      fullSchema: generateSettingsJSONSchema(),
    }
  }
}

/**
 * Filters invalid permission rules from raw parsed JSON data before schema validation.
 * This prevents one bad rule from poisoning the entire settings file.
 * Returns warnings for each filtered rule.
 */
/** Bounds accepted by SettingsSchema().modelContextWindows. */
const CONTEXT_WINDOW_MIN = 4_096
const CONTEXT_WINDOW_MAX = 10_000_000

/**
 * Coerce a raw `modelContextWindows` value the same way
 * `z.coerce.number().int()` does, without committing to a rewrite: numeric
 * strings stay strings in the data so the schema keeps owning the conversion.
 * Returns undefined for anything the schema would reject.
 */
function coerceContextWindowValue(value: unknown): number | undefined {
  let numeric: number
  if (typeof value === 'number') {
    numeric = value
  } else if (typeof value === 'string') {
    if (value.trim() === '') return undefined
    numeric = Number(value)
  } else {
    return undefined
  }
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) return undefined
  if (numeric < CONTEXT_WINDOW_MIN || numeric > CONTEXT_WINDOW_MAX) {
    return undefined
  }
  return numeric
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Pre-schema sanitizer for `modelContextWindows` (G8, 2026-12-08 follow-up).
 *
 * The schema validates the whole record as one unit, so a single bad entry
 * used to fail the entire file: `settings: null` and every other key in the
 * file silently dropped, while the warning claimed only that entry was
 * ignored. Invalid entries are now removed here — one warning per removed
 * entry — and the rest of the file keeps validating.
 */
export function sanitizeContextWindowSettings(
  data: unknown,
  filePath: string,
): ValidationError[] {
  if (!isPlainObject(data)) return []
  if (!('modelContextWindows' in data)) return []
  const windows = data.modelContextWindows
  if (windows === undefined) return []

  const warnings: ValidationError[] = []

  if (!isPlainObject(windows)) {
    delete data.modelContextWindows
    warnings.push({
      file: filePath,
      path: 'modelContextWindows',
      message: `modelContextWindows must be an object of {model: tokens}; the field was removed and the rest of this file stays in effect.`,
      invalidValue: windows,
      suggestion: `Declare it as e.g. "modelContextWindows": {"<model>": 262144}.`,
    })
    return warnings
  }

  for (const [model, value] of Object.entries(windows)) {
    if (coerceContextWindowValue(value) !== undefined) continue
    delete windows[model]
    warnings.push({
      file: filePath,
      path: `modelContextWindows.${model}`,
      message:
        `Invalid context window for "${model}" — the entry was removed (expected an integer between ` +
        `${CONTEXT_WINDOW_MIN} and ${CONTEXT_WINDOW_MAX}); the rest of this settings file stays in effect.`,
      invalidValue: value,
      suggestion: `Declare the endpoint's real window, e.g. "modelContextWindows": {"${model}": 262144}.`,
    })
  }
  return warnings
}

/**
 * Cross-field sanity warnings for the context-window knobs (G8, 2026-12-08).
 * Non-fatal: nothing is modified, we only explain relationships the user may
 * have mis-set. `maxContextTokens` is a local BUDGET cap (it clamps down only,
 * never raises the effective window); `modelContextWindows` states the ENDPOINT
 * reality. A cap above every declared window is a no-op; a missing declaration
 * for a >200K openai-compat endpoint silently falls back to the 200K default.
 */
export function contextWindowSettingWarnings(
  data: unknown,
  filePath: string,
): ValidationError[] {
  if (!data || typeof data !== 'object') return []
  const obj = data as Record<string, unknown>
  const warnings: ValidationError[] = []
  const cap = obj.maxContextTokens
  const windows = obj.modelContextWindows
  if (typeof cap === 'number' && Number.isFinite(cap)) {
    if (isPlainObject(windows)) {
      const entries = Object.values(windows)
        .map(coerceContextWindowValue)
        .filter((v): v is number => v !== undefined)
      if (entries.length > 0 && cap > Math.max(...entries)) {
        warnings.push({
          file: filePath,
          path: 'maxContextTokens',
          message:
            `maxContextTokens (${cap}) is above every declared modelContextWindows value — it has no effect. ` +
            `maxContextTokens only clamps the usable budget DOWN; the endpoint's real capacity lives in modelContextWindows.`,
          suggestion: `Remove maxContextTokens or set it below the model's window (${Math.max(...entries)}).`,
        })
      }
    }
  }
  return warnings
}

/**
 * OpenAI-compat endpoints with windows larger than the 200K default need an
 * explicit modelContextWindows entry; without it maxContextTokens cannot
 * raise anything (it clamps down only). Warn once per settings load when a cap
 * above the default exists with no per-model declaration.
 */
export function openaiCompatWindowHint(
  data: unknown,
  filePath: string,
): ValidationError[] {
  if (!data || typeof data !== 'object') return []
  const obj = data as Record<string, unknown>
  const cap = obj.maxContextTokens
  const windows = obj.modelContextWindows
  const hasWindows =
    windows && typeof windows === 'object' && Object.keys(windows).length > 0
  if (typeof cap === 'number' && cap > 200_000 && !hasWindows) {
    return [
      {
        file: filePath,
        path: 'modelContextWindows',
        message:
          `maxContextTokens=${cap} exceeds the 200K default window but no modelContextWindows is declared — ` +
          `the effective window stays 200K and the cap is inert. Third-party large-window endpoints (vLLM/OpenAI-compat) ` +
          `must declare e.g. "modelContextWindows": {"<model>": 262144}.`,
        suggestion: 'Add modelContextWindows for the target model.',
      },
    ]
  }
  return []
}

export function filterInvalidPermissionRules(
  data: unknown,
  filePath: string,
): ValidationError[] {
  if (!data || typeof data !== 'object') return []
  const obj = data as Record<string, unknown>
  if (!obj.permissions || typeof obj.permissions !== 'object') return []
  const perms = obj.permissions as Record<string, unknown>

  const warnings: ValidationError[] = []
  for (const key of ['allow', 'deny', 'ask'] as const) {
    const rules = perms[key]
    if (!Array.isArray(rules)) continue

    perms[key] = rules.filter(rule => {
      if (typeof rule !== 'string') {
        warnings.push({
          file: filePath,
          path: `permissions.${key}`,
          message: `Non-string value in ${key} array was removed`,
          invalidValue: rule,
        })
        return false
      }
      // PR-0a: pass behavior so vault whole-tool allow is rejected on the
      // allow array but the same rule under deny stays as a kill switch.
      const result = validatePermissionRule(rule, key)
      if (!result.valid) {
        let message = `Invalid permission rule "${rule}" was skipped`
        if (result.error) message += `: ${result.error}`
        if (result.suggestion) message += `. ${result.suggestion}`
        warnings.push({
          file: filePath,
          path: `permissions.${key}`,
          message,
          invalidValue: rule,
        })
        return false
      }
      return true
    })
  }
  return warnings
}
