import type {
  BetaToolUnion,
  BetaMessage,
  BetaUsage,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { SystemPrompt } from '../../../utils/systemPromptType.js'
import type {
  Message,
  StreamEvent,
  SystemAPIErrorMessage,
  AssistantMessage,
  UserMessage,
} from '../../../types/message.js'
import type { AgentId } from '../../../types/ids.js'
import type { Tools } from '../../../Tool.js'
import { getSessionId } from '../../../bootstrap/state.js'
import { getOpenAIClient } from './client.js'
import {
  formatOpenAIPromptCacheKey,
  getOfficialOpenAIPromptCacheKey,
  updateOpenAIUsage,
} from './openaiShared.js'
import {
  anthropicMessagesToOpenAI,
  resolveOpenAIModel,
  adaptOpenAIStreamToAnthropic,
  anthropicToolsToOpenAI,
  anthropicToolChoiceToOpenAI,
} from '@ant/model-provider'
import { isChatGPTAuthEnabled } from './chatgptAuth.js'
import {
  adaptResponsesStreamToAnthropic,
  buildResponsesRequest,
  createChatGPTResponsesStream,
  type ResponsesReasoningEffort,
} from './responsesAdapter.js'
import { normalizeMessagesForAPI } from '../../../utils/messages.js'
import { toolToAPISchema } from '../../../utils/api.js'
import {
  getEmptyToolPermissionContext,
  toolMatchesName,
} from '../../../Tool.js'
import { logForDebugging } from '../../../utils/debug.js'
import { addToTotalSessionCost } from '../../../cost-tracker.js'
import { calculateUSDCost } from '../../../utils/modelCost.js'
import {
  isOpenAIThinkingEnabled,
  resolveOpenAIMaxTokens,
  buildOpenAIRequestBody,
} from './requestBody.js'
import { recordLLMObservation } from '../../../services/langfuse/tracing.js'
import {
  convertMessagesToLangfuse,
  convertOutputToLangfuse,
  convertToolsToLangfuse,
} from '../../../services/langfuse/convert.js'
export {
  isOpenAIThinkingEnabled,
  resolveOpenAIMaxTokens,
  buildOpenAIRequestBody,
}
import {
  formatBudgetStarvationMessage,
  getModelMaxOutputTokens,
  getRequestBudget,
  type RequestBudget,
} from '../../../utils/context.js'
import {
  API_ERROR_MESSAGE_PREFIX,
  type ContextOverflowDetection,
  createPromptTooLongErrorMessage,
  detectContextOverflowError,
  recordProvisionalOverflowLimit,
} from '../errors.js'
import { recordObservedContextLimit } from '../../../utils/contextLimitOverride.js'
import {
  OUTPUT_API_ERROR_BUDGET_STARVED,
  OUTPUT_API_ERROR_MAX_TOKENS,
  OUTPUT_API_ERROR_WINDOW_LIMITED,
} from '../../../utils/outputBudget.js'

/**
 * Below this output budget, thinking consumes the whole allowance and the
 * user-visible answer comes back empty. Thinking is disabled for that request.
 */
const MIN_REASONING_BUDGET_TOKENS = 2_048
import type { Options } from '../claude.js'
import { withQueueHints } from '../vllmQueue/gate.js'
import { randomUUID } from 'crypto'
import {
  createAssistantAPIErrorMessage,
  createUserMessage,
  normalizeContentFromAPI,
} from '../../../utils/messages.js'
import type { SDKAssistantMessageError } from '../../../entrypoints/agentSdkTypes.js'
import {
  isSearchExtraToolsEnabled,
  isDeferredToolsDeltaEnabled,
} from '../../../utils/searchExtraTools.js'
import {
  formatDeferredToolLine,
  isDeferredTool,
  SEARCH_EXTRA_TOOLS_TOOL_NAME,
} from '@claude-code-best/builtin-tools/tools/SearchExtraToolsTool/prompt.js'

function convertToResponsesReasoningEffort(
  effortValue: unknown,
): ResponsesReasoningEffort | undefined {
  if (effortValue === 'low') return 'low'
  if (effortValue === 'medium') return 'medium'
  if (effortValue === 'high') return 'high'
  if (effortValue === 'xhigh') return 'xhigh'
  if (effortValue === 'max') return 'max'
  if (typeof effortValue === 'number') return 'high'
  return undefined
}

function getChatGPTResponsesReasoningEffort(
  effortValue: unknown,
): ResponsesReasoningEffort | undefined {
  const envOverride = process.env.CLAUDE_CODE_EFFORT_LEVEL?.toLowerCase()
  if (envOverride === 'auto' || envOverride === 'unset') return undefined
  return (
    convertToResponsesReasoningEffort(envOverride) ??
    convertToResponsesReasoningEffort(effortValue) ??
    'medium'
  )
}

/**
 * Mirrors the Anthropic request path's deferred-tool announcement for OpenAI.
 *
 * OpenAI-compatible endpoints cannot consume Anthropic's `defer_loading` or
 * `tool_reference` beta payloads directly, so the model needs the same textual
 * list of deferred MCP tool names that Anthropic receives before it can ask
 * SearchExtraToolsTool to load their full schemas.
 */
function prependDeferredToolListIfNeeded(
  messages: (AssistantMessage | UserMessage)[],
  tools: Tools,
  deferredToolNames: Set<string>,
  useSearchExtraTools: boolean,
): (AssistantMessage | UserMessage)[] {
  if (!useSearchExtraTools || isDeferredToolsDeltaEnabled()) return messages

  const deferredToolList = tools
    .filter(tool => deferredToolNames.has(tool.name))
    .map(formatDeferredToolLine)
    .sort()
    .join('\n')

  if (!deferredToolList) return messages

  return [
    createUserMessage({
      content: `<available-deferred-tools>\n${deferredToolList}\n</available-deferred-tools>`,
      isMeta: true,
    }),
    ...messages,
  ]
}

function isOpenAIConvertibleMessage(
  msg: Message,
): msg is AssistantMessage | UserMessage {
  return msg.type === 'assistant' || msg.type === 'user'
}

/**
 * Assemble the final AssistantMessage (and optional max_tokens error) from
 * accumulated stream state. Extracted to avoid duplication between the
 * `message_stop` handler and the post-loop safety fallback.
 */
function assembleFinalAssistantOutputs(params: {
  partialMessage: BetaMessage | null
  contentBlocks: Record<number, Record<string, unknown>>
  tools: Tools
  agentId: string | undefined
  usage: {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
  }
  stopReason: string | null
  maxTokens: number
  /** Budget for this request; drives window-limited wording. */
  budget?: RequestBudget
}): (AssistantMessage | SystemAPIErrorMessage)[] {
  const {
    partialMessage,
    contentBlocks,
    tools,
    agentId,
    usage,
    stopReason,
    maxTokens,
    budget,
  } = params
  const outputs: (AssistantMessage | SystemAPIErrorMessage)[] = []

  const allBlocks = Object.keys(contentBlocks)
    .sort((a, b) => Number(a) - Number(b))
    .map(k => contentBlocks[Number(k)])
    .filter(Boolean)

  if (allBlocks.length > 0 && partialMessage) {
    outputs.push({
      message: {
        ...partialMessage,
        content: normalizeContentFromAPI(
          allBlocks as unknown as BetaMessage['content'],
          tools,
          agentId as AgentId | undefined,
        ),
        usage,
        stop_reason: stopReason,
        stop_sequence: null,
      } as AssistantMessage['message'],
      requestId: undefined,
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
    } as AssistantMessage)
  }

  if (stopReason === 'max_tokens') {
    const windowLimited =
      budget?.windowLimited === true && maxTokens === budget.maxOutput
    outputs.push(
      createAssistantAPIErrorMessage({
        content:
          windowLimited && budget
            ? `${API_ERROR_MESSAGE_PREFIX}: Response stopped at the ${maxTokens}-token output ceiling, ` +
              `which is all the ${budget.window}-token window has left ` +
              `(${budget.estimatedInput} tokens in context). ` +
              `Run /compact to free context, then retry.`
            : `Output truncated: response exceeded the ${maxTokens} token limit. ` +
              `Set OPENAI_MAX_TOKENS or CLAUDE_CODE_MAX_OUTPUT_TOKENS to override.`,
        apiError: windowLimited
          ? OUTPUT_API_ERROR_WINDOW_LIMITED
          : OUTPUT_API_ERROR_MAX_TOKENS,
        error: 'max_output_tokens',
      }),
    )
  }

  return outputs
}

/**
 * OpenAI-compatible query path. Converts Anthropic-format messages/tools to
 * OpenAI format, calls the OpenAI-compatible endpoint, and converts the
 * SSE stream back to Anthropic BetaRawMessageStreamEvent for consumption
 * by the existing query pipeline.
 */
export async function* queryModelOpenAI(
  messages: Message[],
  systemPrompt: SystemPrompt,
  tools: Tools,
  signal: AbortSignal,
  options: Options,
): AsyncGenerator<
  StreamEvent | AssistantMessage | SystemAPIErrorMessage,
  void
> {
  // 1. Resolve model name. Hoisted above the try so the catch block can learn
  //    against the exact model the request was budgeted with.
  const openaiModel = resolveOpenAIModel(options.model)
  // Window this turn was budgeted against, kept for the 413 fallback in catch.
  let budgetWindow: number | undefined
  try {
    // 2. Normalize messages using shared preprocessing
    const messagesForAPI = normalizeMessagesForAPI(messages, tools)

    // 3. Check if tool search is enabled (similar to Anthropic path)
    const useSearchExtraTools = await isSearchExtraToolsEnabled(
      options.model,
      tools,
      options.getToolPermissionContext ||
        (async () => getEmptyToolPermissionContext()),
      options.agents || [],
      options.querySource,
    )

    // 4. Build deferred tools set (similar to Anthropic path)
    const deferredToolNames = new Set<string>()
    if (useSearchExtraTools) {
      for (const t of tools) {
        if (isDeferredTool(t)) deferredToolNames.add(t.name)
      }
    }

    // 5. Filter tools (similar to Anthropic path)
    // Never include deferred tools in the API tools array — they are invoked
    // via ExecuteExtraTool which looks them up from the global tool registry
    // at runtime. Keeping the tools array stable preserves the prompt cache.
    let filteredTools = tools
    if (useSearchExtraTools && deferredToolNames.size > 0) {
      filteredTools = tools.filter(tool => {
        // Always include non-deferred tools
        if (!deferredToolNames.has(tool.name)) return true
        // Always include SearchExtraToolsTool (so it can discover more tools)
        if (toolMatchesName(tool, SEARCH_EXTRA_TOOLS_TOOL_NAME)) return true
        // All other deferred tools are excluded — use ExecuteExtraTool instead
        return false
      })
    }

    // 6. Build tool schemas with deferLoading flag
    const toolSchemas = await Promise.all(
      filteredTools.map(tool =>
        toolToAPISchema(tool, {
          getToolPermissionContext: options.getToolPermissionContext,
          tools,
          agents: options.agents,
          allowedAgentTypes: options.allowedAgentTypes,
          model: options.model,
          deferLoading: useSearchExtraTools && deferredToolNames.has(tool.name),
        }),
      ),
    )

    // 7. Filter out non-standard tools (server tools like advisor)
    const standardTools = toolSchemas.filter(
      (t): t is BetaToolUnion & { type: string } => {
        const anyT = t as unknown as Record<string, unknown>
        return (
          anyT.type !== 'advisor_20260301' && anyT.type !== 'computer_20250124'
        )
      },
    )

    // 8. Convert messages and tools to OpenAI format
    const enableThinking = isOpenAIThinkingEnabled(openaiModel)
    const openAIConvertibleMessages = messagesForAPI.filter(
      isOpenAIConvertibleMessage,
    )
    const messagesWithDeferredToolList = prependDeferredToolListIfNeeded(
      openAIConvertibleMessages,
      tools,
      deferredToolNames,
      useSearchExtraTools,
    )
    const openaiMessages = anthropicMessagesToOpenAI(
      messagesWithDeferredToolList,
      systemPrompt,
      { enableThinking },
    )
    const openaiTools = anthropicToolsToOpenAI(standardTools)
    const openaiToolChoice = anthropicToolChoiceToOpenAI(options.toolChoice)
    const reasoningEffort = getChatGPTResponsesReasoningEffort(
      options.effortValue,
    )

    // 9. Log tool filtering details
    if (useSearchExtraTools) {
      const includedDeferredTools = filteredTools.filter(t =>
        deferredToolNames.has(t.name),
      ).length
      logForDebugging(
        `[OpenAI] Tool search enabled: ${includedDeferredTools}/${deferredToolNames.size} deferred tools included, total tools=${openaiTools.length}`,
      )
    } else {
      logForDebugging(
        `[OpenAI] Tool search disabled, total tools=${openaiTools.length}`,
      )
    }

    // 10. Compute max_tokens — required by most OpenAI-compatible endpoints.
    //     Without this the server uses a tiny default, and when
    //     thinking is enabled the thinking phase consumes the entire budget
    //     leaving no tokens for the final response.
    //
    //     Use upperLimit (not the slot-cap default) because the Anthropic path's
    //     slot-reservation cap (CAPPED_DEFAULT_MAX_TOKENS=8k) is paired with an
    //     auto-retry at 64k in query.ts. The OpenAI path has no such retry, so
    //     using the capped 8k default would silently truncate responses in
    //     multi-turn conversations where thinking consumes most of the budget.
    //
    //     Override priority:
    //     1. options.maxOutputTokensOverride (programmatic)
    //     2. OPENAI_MAX_TOKENS env var (OpenAI-specific, useful for local models
    //        with small context windows, e.g. RTX 3060 12GB running 65536-token models)
    //     3. CLAUDE_CODE_MAX_OUTPUT_TOKENS env var (generic override)
    //     4. upperLimit default (64000)
    const { upperLimit } = getModelMaxOutputTokens(openaiModel)
    // Clamp against the effective window: many OpenAI-compatible endpoints
    // reject any request where input + max_tokens exceeds the window, so a
    // fixed 64k budget fails as soon as the conversation is 70k+ tokens long
    // on a 131k model.
    const requestedMaxTokens = resolveOpenAIMaxTokens(
      upperLimit,
      options.maxOutputTokensOverride,
    )
    const budget = getRequestBudget(
      openaiModel,
      { system: systemPrompt, messages: openaiMessages, tools: openaiTools },
      requestedMaxTokens,
    )
    const maxTokens = budget.maxOutput
    budgetWindow = budget.window

    // Pre-dispatch gate: a starved budget produces a few hundred tokens of
    // answer and then three continuation retries that re-send the full
    // context. Refuse before the fetch instead.
    if (budget.starved) {
      logForDebugging(
        `[budget] refusing request: window=${budget.window} (${budget.windowSource}) estInput=${budget.estimatedInput} maxOutput=${budget.maxOutput}`,
        { level: 'warn' },
      )
      yield createAssistantAPIErrorMessage({
        content: formatBudgetStarvationMessage(budget),
        apiError: OUTPUT_API_ERROR_BUDGET_STARVED,
        error: 'max_output_tokens',
      })
      return
    }

    // Thinking keeps consuming the whole budget on OpenAI-compatible
    // endpoints when the window clamps max_tokens down. Below a usable
    // reasoning floor the answer would be empty, so disable it for this turn.
    const effectiveThinking =
      enableThinking && maxTokens >= MIN_REASONING_BUDGET_TOKENS

    const useChatGPTResponses = isChatGPTAuthEnabled()
    // OpenAI's official OAuth and API-key routes share the same prompt-cache
    // contract. Scope the key to the real conversation so resumed turns stay
    // sticky while unrelated sessions do not share a routing bucket. Generic
    // compatible endpoints intentionally receive no OpenAI-specific fields.
    const sessionId = getSessionId()
    const sessionPromptCacheKey = formatOpenAIPromptCacheKey(sessionId)
    const promptCacheKey = useChatGPTResponses
      ? sessionPromptCacheKey
      : getOfficialOpenAIPromptCacheKey(process.env.OPENAI_BASE_URL, sessionId)
    const useOfficialOpenAICache = promptCacheKey !== undefined

    logForDebugging(
      `[OpenAI] Calling model=${openaiModel}, messages=${openaiMessages.length}, tools=${openaiTools.length}, thinking=${enableThinking}${promptCacheKey ? `, prompt_cache_key=${promptCacheKey}` : ''}`,
    )

    // 11. Call OpenAI API with streaming. ChatGPT subscription auth uses the
    // Codex Responses backend; API-key/OpenAI-compatible auth keeps the
    // existing Chat Completions adapter.
    // vLLM 排队提示（方案 v2.1 批次3）：请求发出前启动 gate 观察；
    // 响应头到达≠受理（vLLM 排队时先回头再排 body），收到首个流数据块
    // （或流终止/错误）才 dispose 撕行。off/非本机/后台请求在 withQueueHints
    // 入口即短路，这里零开销。
    const queueBaseUrl =
      process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
    const queueHandle = withQueueHints({
      baseUrl: queueBaseUrl,
      querySource: options.querySource,
    })
    // 只有真正启动的 gate 才包装流；NOOP 句柄下流对象保持原样（纯外挂）。
    const gateStream = <T extends AsyncIterable<unknown>>(stream: T): T =>
      queueHandle.active
        ? gateStreamUntilFirstChunk(stream, queueHandle.dispose)
        : stream
    const adaptedStream = useChatGPTResponses
      ? adaptResponsesStreamToAnthropic(
          gateStream(
            await createChatGPTResponsesStream({
              request: buildResponsesRequest({
                model: openaiModel,
                messages: openaiMessages,
                tools: openaiTools,
                toolChoice: openaiToolChoice,
                reasoningEffort,
                promptCacheKey: sessionPromptCacheKey,
              }),
              signal,
              fetchOverride: options.fetchOverride as unknown as typeof fetch,
            }).catch(err => {
              queueHandle.dispose()
              throw err
            }),
          ),
          openaiModel,
        )
      : adaptOpenAIStreamToAnthropic(
          gateStream(
            await getOpenAIClient({
              maxRetries: 0,
              fetchOverride: options.fetchOverride as unknown as typeof fetch,
              source: options.querySource,
            })
              .chat.completions.create(
                buildOpenAIRequestBody({
                  model: openaiModel,
                  messages: openaiMessages,
                  tools: openaiTools,
                  toolChoice: openaiToolChoice,
                  enableThinking: effectiveThinking,
                  maxTokens,
                  temperatureOverride: options.temperatureOverride,
                  promptCacheKey,
                }),
                { signal },
              )
              .catch(err => {
                queueHandle.dispose()
                throw err
              }),
          ),
          openaiModel,
          { includeCacheWriteTokens: useOfficialOpenAICache },
        )

    // 12. Convert OpenAI stream to Anthropic events, then process into
    //     AssistantMessage + StreamEvent (matching the Anthropic path behavior)

    // Accumulate content blocks and usage, same as the Anthropic path in claude.ts
    const contentBlocks: Record<number, Record<string, unknown>> = {}
    const collectedMessages: AssistantMessage[] = []
    let partialMessage: BetaMessage | null = null
    let stopReason: string | null = null
    let usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }
    let ttftMs = 0
    const start = Date.now()

    for await (const event of adaptedStream) {
      switch (event.type) {
        case 'message_start': {
          partialMessage = event.message
          ttftMs = Date.now() - start
          if (event.message.usage) {
            usage = {
              ...usage,
              ...(event.message.usage as unknown as typeof usage),
            }
          }
          break
        }
        case 'content_block_start': {
          const idx = event.index
          const cb = event.content_block
          if (cb.type === 'tool_use') {
            contentBlocks[idx] = { ...cb, input: '' }
          } else if (cb.type === 'text') {
            contentBlocks[idx] = { ...cb, text: '' }
          } else if (cb.type === 'thinking') {
            contentBlocks[idx] = { ...cb, thinking: '', signature: '' }
          } else {
            contentBlocks[idx] = { ...cb }
          }
          break
        }
        case 'content_block_delta': {
          const idx = event.index
          const delta = event.delta
          const block = contentBlocks[idx]
          if (!block) break
          if (delta.type === 'text_delta') {
            block.text = ((block.text as string | undefined) || '') + delta.text
          } else if (delta.type === 'input_json_delta') {
            block.input =
              ((block.input as string | undefined) || '') + delta.partial_json
          } else if (delta.type === 'thinking_delta') {
            block.thinking =
              ((block.thinking as string | undefined) || '') + delta.thinking
          } else if (delta.type === 'signature_delta') {
            block.signature = delta.signature
          }
          break
        }
        case 'content_block_stop': {
          // Block accumulation is complete; assembly happens at message_stop.
          break
        }
        case 'message_delta': {
          const deltaUsage = event.usage
          if (deltaUsage) {
            usage = updateOpenAIUsage(
              usage,
              deltaUsage as unknown as Parameters<typeof updateOpenAIUsage>[1],
            )
          }
          if (event.delta.stop_reason != null) {
            stopReason = event.delta.stop_reason
          }
          break
        }
        case 'message_stop': {
          // Assemble ONE AssistantMessage with ALL content blocks, matching the
          // Anthropic SDK path. Real usage (input + output tokens) is available
          // here and injected so tokenCountWithEstimation() can read it.
          if (partialMessage) {
            for (const output of assembleFinalAssistantOutputs({
              partialMessage,
              contentBlocks,
              tools,
              agentId: options.agentId,
              usage,
              stopReason,
              maxTokens,
              budget,
            })) {
              if (output.type === 'assistant') {
                collectedMessages.push(output)
              }
              yield output
            }
            // Reset partialMessage so the post-loop safety fallback does not
            // yield a second identical AssistantMessage.
            partialMessage = null
          }
          // Track cost and token usage
          if (usage.input_tokens + usage.output_tokens > 0) {
            const costUSD = calculateUSDCost(
              openaiModel,
              usage as unknown as BetaUsage,
            )
            addToTotalSessionCost(
              costUSD,
              usage as unknown as BetaUsage,
              options.model,
            )
          }
          break
        }
      }

      // Also yield as StreamEvent for real-time display (matching Anthropic path)
      yield {
        type: 'stream_event',
        event,
        ...(event.type === 'message_start' ? { ttftMs } : undefined),
      } as StreamEvent
    }

    // Record LLM observation in Langfuse (no-op if not configured)
    recordLLMObservation(options.langfuseTrace ?? null, {
      model: openaiModel,
      provider: 'openai',
      input: convertMessagesToLangfuse(openaiMessages),
      output: convertOutputToLangfuse(collectedMessages),
      usage: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
      },
      startTime: new Date(start),
      endTime: new Date(),
      completionStartTime: ttftMs > 0 ? new Date(start + ttftMs) : undefined,
      tools: convertToolsToLangfuse(toolSchemas as unknown[]),
      ...(effectiveThinking && { thinking: { type: 'enabled' } }),
    })

    // Safety: if stream ended without message_stop, assemble and yield whatever we have
    if (partialMessage) {
      for (const output of assembleFinalAssistantOutputs({
        partialMessage,
        contentBlocks,
        tools,
        agentId: options.agentId,
        usage,
        stopReason,
        maxTokens,
        budget,
      })) {
        yield output
      }
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    logForDebugging(`[OpenAI] Error: ${errorMessage}`, { level: 'error' })
    // Learn against the model the endpoint actually saw: getRequestBudget
    // above budgets with `openaiModel`, so a value recorded under
    // `options.model` would never be read back on the next turn.
    const overflow = learnContextOverflowFromError(openaiModel, error, {
      currentWindow: budgetWindow,
    })
    if (overflow) {
      logForDebugging(
        `[OpenAI] context overflow: session model=${options.model} upstream model=${openaiModel} learned limit=${overflow.limit ?? 'unknown'}`,
        { level: 'info' },
      )
      // Same PTL contract as the Anthropic path: query.ts recognizes the
      // message, gives reactive compact one attempt and retries with the
      // compacted history in THIS turn.
      yield createPromptTooLongErrorMessage(overflow.detail)
      return
    }
    yield createAssistantAPIErrorMessage({
      content: `API Error: ${errorMessage}`,
      apiError: 'api_error',
      error: (error instanceof Error
        ? error
        : new Error(String(error))) as unknown as SDKAssistantMessageError,
    })
  }
}

/**
 * Context-overflow errors (vLLM/Azure/OpenAI-style 400/413) teach us the
 * endpoint's real window so the NEXT turn budgets correctly instead of
 * repeatedly eating the same 400. Mirrors the claude.ts branch of
 * getAssistantMessageFromError; non-overflow errors record nothing.
 * Exported for smoke coverage of the learning seam.
 */
export function learnContextOverflowFromError(
  model: string,
  error: unknown,
  options?: { currentWindow?: number; endpoint?: string },
): ContextOverflowDetection | null {
  const overflow = detectContextOverflowError(error)
  if (!overflow) return null
  if (overflow.limit !== undefined) {
    recordObservedContextLimit(model, overflow.limit, {
      endpoint: options?.endpoint,
    })
    logForDebugging(
      `[OpenAI] recorded observed context limit for ${model}: ${overflow.limit}`,
      { level: 'info' },
    )
  } else if (
    overflow.kind === 'request_body' &&
    options?.currentWindow !== undefined &&
    !isOfficialOpenAIEndpoint(options.endpoint)
  ) {
    const next = recordProvisionalOverflowLimit(
      model,
      options.currentWindow,
      options.endpoint,
    )
    logForDebugging(
      `[OpenAI] request body rejected (413) for ${model}: provisional window ${next ?? 'unchanged'} (was ${options.currentWindow})`,
      { level: 'warn' },
    )
  }
  return overflow
}

/** Official OpenAI endpoints never get the proportional 413 downscale. */
function isOfficialOpenAIEndpoint(endpoint?: string): boolean {
  const base = endpoint ?? process.env.OPENAI_BASE_URL
  if (!base) return true
  try {
    return new URL(base).host.toLowerCase() === 'api.openai.com'
  } catch {
    return false
  }
}

/**
 * 让排队 gate 活到「流真正开始产出」而不是「响应头到达」。
 *
 * vLLM 在请求仍排队（waiting）时就回 200 + 响应头，body 要等准入后才开始；
 * 若在头到达就 dispose，排队行刚出现就被撕掉。这里包一层 async iterable：
 * 首个 item / 流终止 / 抛错时才 dispose。Proxy 只为拦截 Symbol.asyncIterator，
 * 其余属性与方法透传（函数绑定回原对象，避免破坏 SDK 的私有字段）。
 */
/**
 * Whether an OpenAI stream chunk means the model actually produced something.
 *
 * A vLLM endpoint can emit keep-alive / metadata chunks while the request is
 * still queued, so only a text, reasoning or tool-call delta, a finish reason,
 * or the end of the stream ends the queue line.
 */
export function isReleaseStreamChunk(chunk: unknown): boolean {
  if (chunk === null || chunk === undefined) return false
  if (typeof chunk === 'string') {
    return (
      /"content"\s*:\s*"(?!")/.test(chunk) ||
      /"reasoning(?:_content)?"\s*:\s*"(?!")/.test(chunk) ||
      /"tool_calls"\s*:\s*\[\s*\{/.test(chunk) ||
      /"finish_reason"\s*:\s*"(?!null)/.test(chunk) ||
      chunk.trim() === '[DONE]'
    )
  }
  const choices = (chunk as { choices?: unknown }).choices
  if (!Array.isArray(choices)) {
    // 未知结构：按产出处理，避免排队行永久挂着。
    return true
  }
  for (const choice of choices as Array<{
    finish_reason?: unknown
    delta?: Record<string, unknown>
  }>) {
    if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
      return true
    }
    const delta = choice?.delta
    if (!delta) continue
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      return true
    }
    if (
      typeof delta.reasoning_content === 'string' &&
      delta.reasoning_content.length > 0
    ) {
      return true
    }
    if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
      return true
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      return true
    }
  }
  return false
}

export function gateStreamUntilFirstChunk<T extends AsyncIterable<unknown>>(
  stream: T,
  dispose: () => void,
): T {
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    dispose()
  }
  return new Proxy(stream, {
    get(target, prop, receiver) {
      if (prop === Symbol.asyncIterator) {
        return () => {
          const inner = (target as AsyncIterable<unknown>)[
            Symbol.asyncIterator
          ]()
          return {
            async next() {
              try {
                const r = await inner.next()
                if (r.done === true || isReleaseStreamChunk(r.value)) {
                  finish()
                }
                return r
              } catch (err) {
                finish()
                throw err
              }
            },
            async return(value?: unknown) {
              finish()
              return inner.return ? inner.return(value) : { done: true, value }
            },
            async throw(err?: unknown) {
              finish()
              if (inner.throw) return inner.throw(err)
              throw err
            },
          }
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as T
}
