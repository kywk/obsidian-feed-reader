import { describe, expect, it, vi } from 'vitest';
import {
  buildChatCompletionsUrl,
  parseChatCompletionResponse,
  summarizeWithEndpoint,
  validateLlmEndpoint,
  type HttpPost,
  type LlmEndpointConfig,
} from '../../src/enrichment/llm';

const baseConfig: LlmEndpointConfig = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test-key',
  model: 'gpt-4o-mini',
};

describe('buildChatCompletionsUrl', () => {
  it('appends /chat/completions to base URLs and strips trailing slashes', () => {
    expect(buildChatCompletionsUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/chat/completions');
    expect(buildChatCompletionsUrl('https://api.openai.com/v1///')).toBe('https://api.openai.com/v1/chat/completions');
    expect(buildChatCompletionsUrl('http://localhost:11434/v1')).toBe('http://localhost:11434/v1/chat/completions');
  });

  it('keeps existing /chat/completions path without duplicating it', () => {
    expect(buildChatCompletionsUrl('https://example.com/custom/chat/completions')).toBe('https://example.com/custom/chat/completions');
    expect(buildChatCompletionsUrl('https://example.com/custom/chat/completions/')).toBe('https://example.com/custom/chat/completions');
  });

  it('rejects empty, malformed, or non-http(s) URLs', () => {
    expect(() => buildChatCompletionsUrl('')).toThrow();
    expect(() => buildChatCompletionsUrl('not-a-url')).toThrow();
    expect(() => buildChatCompletionsUrl('file:///etc/passwd')).toThrow('http');
    expect(() => buildChatCompletionsUrl('javascript:alert(1)')).toThrow('http');
  });
});

describe('validateLlmEndpoint', () => {
  it('accepts valid config with or without API key', () => {
    expect(() => validateLlmEndpoint(baseConfig)).not.toThrow();
    expect(() => validateLlmEndpoint({ baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' })).not.toThrow();
  });

  it('rejects empty model', () => {
    expect(() => validateLlmEndpoint({ ...baseConfig, model: '   ' })).toThrow('模型');
  });
});

describe('parseChatCompletionResponse', () => {
  it('extracts string message content and array text parts', () => {
    expect(parseChatCompletionResponse(JSON.stringify({
      choices: [{ message: { content: '  繁體中文摘要  ' } }],
    }))).toBe('繁體中文摘要');

    expect(parseChatCompletionResponse(JSON.stringify({
      choices: [{ message: { content: [{ type: 'text', text: '段落一' }, { type: 'text', text: '段落二' }] } }],
    }))).toBe('段落一段落二');
  });

  it('rejects invalid JSON, API errors, empty content, and oversized responses', () => {
    expect(() => parseChatCompletionResponse('not json')).toThrow('JSON');
    expect(() => parseChatCompletionResponse(JSON.stringify({ error: { message: 'quota exceeded' } }))).toThrow('quota exceeded');
    expect(() => parseChatCompletionResponse(JSON.stringify({ choices: [{ message: { content: '   ' } }] }))).toThrow('摘要');
    expect(() => parseChatCompletionResponse(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(200) } }] }), 50)).toThrow('上限');
  });
});

describe('summarizeWithEndpoint', () => {
  it('sends standard OpenAI chat completion request with optional Authorization header', async () => {
    const post = vi.fn<HttpPost>(async () => ({
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: '{"summary":"重點摘要","tags":["AI"]}' } }] }),
    }));
    const result = await summarizeWithEndpoint(baseConfig, post, { article: '文章內容', prompt: '請摘要' });
    expect(result).toBe('{"summary":"重點摘要","tags":["AI"]}');
    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, headers] = post.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test-key',
    });
    const parsed = JSON.parse(body) as { model: string; messages: { role: string; content: string }[] };
    expect(parsed.model).toBe('gpt-4o-mini');
    expect(parsed.messages[0]!.role).toBe('system');
    expect(parsed.messages[1]!.role).toBe('user');
    expect(parsed.messages[1]!.content).toBe(JSON.stringify({ article: '文章內容' }));

    await summarizeWithEndpoint({ baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.2' }, post, { article: '本地測試', prompt: 'OK' });
    const [, , localHeaders] = post.mock.calls[1]!;
    expect(localHeaders).toEqual({ 'Content-Type': 'application/json' });
  });

  it('surfaces HTTP errors with server error message when available', async () => {
    const post = vi.fn<HttpPost>(async () => ({
      status: 401,
      text: JSON.stringify({ error: { message: 'Invalid API key' } }),
    }));
    await expect(summarizeWithEndpoint(baseConfig, post, { article: '文章', prompt: '摘要' }))
      .rejects.toThrow('HTTP 401');
  });

  it('handles cancellation and timeouts without waiting for stalled transport', async () => {
    const stalled: HttpPost = () => new Promise(() => {});
    const controller = new AbortController();
    const cancelled = summarizeWithEndpoint(baseConfig, stalled, { article: '文章', prompt: '摘要', signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toThrow('取消');

    await expect(summarizeWithEndpoint(baseConfig, stalled, { article: '文章', prompt: '摘要', timeoutMs: 25 }))
      .rejects.toThrow('逾時');
  });
});
