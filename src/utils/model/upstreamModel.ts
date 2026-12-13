import { resolveOpenAIModel } from '@ant/model-provider'
import { getAPIProvider } from './providers.js'

/**
 * The model key the endpoint actually sees.
 *
 * On the OpenAI channel the request is budgeted against
 * `resolveOpenAIModel(sessionModel)`, and `recordObservedContextLimit` stores
 * learned windows under that upstream key. Every threshold decision that
 * compares against those budgets must use the same key, otherwise it falls
 * back to the 200k default for the session alias and the recovery path is
 * gated off (e.g. a 128k upstream window starving at ~120k while the alias
 * threshold says "compact at 187k").
 */
export function getUpstreamModelName(model: string): string {
  return getAPIProvider() === 'openai' ? resolveOpenAIModel(model) : model
}
