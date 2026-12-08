/**
 * 批次1冒烟（2026-12-08 收尾）：openai 通道 413/400 自学习 + 压缩摘要 think 前缀剥离。
 *
 * 契约：
 * 1. openai 路径的上下文溢出错误（vLLM 风格 400 "maximum context length is 262144"）
 *    必须写入 observed 学习表，下一轮 resolveContextWindow source=observed、
 *    window=真实值、auto 压缩阈值随之下移 —— 修复 2026-12-07 真机 P1 断线
 *    （旧行为：catch 只 yield 原文，从不学习，同一超限内容连续吃 400）。
 * 2. 非溢出错误（auth/429/网络）不得污染 observed。
 * 3. formatCompactSummary 仅剥离头部 "Thinking Process:" 式推理dump
 *    （到 </think> 或到结构化摘要标记），正常摘要零触碰。
 */
import { beforeEach, describe, expect, test } from 'bun:test'
import { learnContextOverflowFromError } from '../../src/services/api/openai/index'
import {
  clearObservedContextLimits,
  getObservedContextLimit,
} from '../../src/utils/contextLimitOverride'
import { getContextWindowForModel } from '../../src/utils/context'
import { formatCompactSummary } from '../../src/services/compact/prompt'
import { setSessionSettingsCache } from '../../src/utils/settings/settingsCache'

describe('openai overflow learning (batch 1, 2026-12-08)', () => {
  beforeEach(() => {
    clearObservedContextLimits()
    setSessionSettingsCache({ settings: {}, errors: [] } as never)
  })

  test('vLLM-style 400 overflow records the real window', () => {
    const err = new Error(
      '400 {"error":{"message":"This model\'s maximum context length is 262144 tokens. However, you requested ... at least 262145 input tokens..."}}',
    )
    const out = learnContextOverflowFromError('qwen3827-smoke-1', err)
    expect(out).not.toBeNull()
    expect(out!.limit).toBe(262_144)
    expect(getObservedContextLimit('qwen3827-smoke-1')).toBe(262_144)
    // next-turn budget uses it even when config advertises more
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'qwen3827-smoke-1': 300_000 },
      } as never,
      errors: [],
    })
    expect(getContextWindowForModel('qwen3827-smoke-1')).toBe(262_144)
  })

  test('non-overflow errors do not pollute observed', () => {
    const auth = new Error('401 incorrect API key')
    expect(learnContextOverflowFromError('qwen3827-smoke-2', auth)).toBeNull()
    expect(getObservedContextLimit('qwen3827-smoke-2')).toBeUndefined()
    const rate = new Error('429 Too Many Requests')
    expect(learnContextOverflowFromError('qwen3827-smoke-2', rate)).toBeNull()
    expect(getObservedContextLimit('qwen3827-smoke-2')).toBeUndefined()
  })

  test('threshold moves down after learning (observed < advertised)', () => {
    // advertised 300k, real 262144 → auto-compact threshold computed from 262144
    const err = new Error(
      "This model's maximum context length is 262144 tokens",
    )
    learnContextOverflowFromError('qwen3827-smoke-3', err)
    setSessionSettingsCache({
      settings: {
        modelContextWindows: { 'qwen3827-smoke-3': 300_000 },
      } as never,
      errors: [],
    })
    expect(getContextWindowForModel('qwen3827-smoke-3')).toBe(262_144)
  })
})

describe('compact summary think-prefix strip (batch 1)', () => {
  test('strips leading Thinking Process dump up to close tag', () => {
    const raw =
      'Thinking Process:\n1. Analyze the request\n2. Write summary\n</think>\n<analysis>x</analysis><summary>\nKey facts\n</summary>'
    const out = formatCompactSummary(raw)
    expect(out).not.toContain('Thinking Process')
    expect(out).toContain('Key facts')
  })

  test('strips dump up to structural marker when no close tag', () => {
    const raw =
      'Thinking Process:\nlots of reasoning here\nmore reasoning\nSummary:\n- actual content line'
    const out = formatCompactSummary(raw)
    expect(out).not.toContain('lots of reasoning')
    expect(out).toContain('actual content line')
  })

  test('normal summary untouched (no think prefix)', () => {
    const raw = '<analysis>draft</analysis>\nSummary:\n- keep this\n- and this'
    const out = formatCompactSummary(raw)
    expect(out).toContain('keep this')
    expect(out).toContain('and this')
  })

  test('mid-text "thinking" mention is not stripped', () => {
    const raw =
      'Summary:\nThe user was thinking about options. <summary>body</summary>'
    const out = formatCompactSummary(raw)
    expect(out).toContain('was thinking about options')
  })
})
