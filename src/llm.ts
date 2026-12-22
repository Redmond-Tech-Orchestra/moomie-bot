/**
 * LLM access via the Vercel AI SDK's OpenAI provider.
 *
 * Selects a concrete model for the logical role (chat/extract/dedup) from
 * config. Authenticates with OPENAI_API_KEY; no OAuth/login flows.
 */
import { createOpenAI } from '@ai-sdk/openai';
import { generateObject, generateText, type LanguageModel } from 'ai';
import type { z } from 'zod';
import { modelFor, type LlmRole } from './config.js';

const openaiProvider = createOpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

/** True when OPENAI_API_KEY is present in env. */
export function hasLlmKey(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

export function getModel(role: LlmRole): LanguageModel {
  return openaiProvider(modelFor(role));
}

export interface LlmTextResult {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** One-shot plain-text generation that works across providers. */
export async function generateLlmText(opts: {
  role: LlmRole;
  prompt: string;
  system?: string;
}): Promise<LlmTextResult> {
  const { text, usage } = await generateText({
    model: getModel(opts.role),
    system: opts.system,
    prompt: opts.prompt,
  });
  return {
    text: text.trim(),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
}

export interface LlmObjectResult<T> {
  object: T;
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * One-shot structured generation that works across providers. Uses the SDK's
 * `generateObject` so JSON output is enforced and validated against `schema`
 * regardless of provider (no hand-rolled JSON parsing or provider-specific
 * response-format flags).
 */
export async function generateLlmObject<T>(opts: {
  role: LlmRole;
  prompt: string;
  system?: string;
  schema: z.ZodType<T>;
}): Promise<LlmObjectResult<T>> {
  const { object, usage } = await generateObject({
    model: getModel(opts.role),
    system: opts.system,
    prompt: opts.prompt,
    schema: opts.schema,
  });
  return {
    object,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
  };
}

