import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { getUpstreamModelName } from '../upstreamModel.js'

const saved = {
  useOpenAI: process.env.CLAUDE_CODE_USE_OPENAI,
  openaiModel: process.env.OPENAI_MODEL,
}

beforeEach(() => {
  delete process.env.CLAUDE_CODE_USE_OPENAI
  delete process.env.OPENAI_MODEL
})

afterAll(() => {
  if (saved.useOpenAI === undefined) delete process.env.CLAUDE_CODE_USE_OPENAI
  else process.env.CLAUDE_CODE_USE_OPENAI = saved.useOpenAI
  if (saved.openaiModel === undefined) delete process.env.OPENAI_MODEL
  else process.env.OPENAI_MODEL = saved.openaiModel
})

describe('getUpstreamModelName', () => {
  test('resolves the session alias to the OpenAI upstream model', () => {
    process.env.CLAUDE_CODE_USE_OPENAI = '1'
    process.env.OPENAI_MODEL = 'Xing4.1-Preview'
    expect(getUpstreamModelName('claude-sonnet-4-6')).toBe('Xing4.1-Preview')
  })

  test('keeps the session model on non-OpenAI channels', () => {
    expect(getUpstreamModelName('claude-sonnet-4-6')).toBe('claude-sonnet-4-6')
  })
})
