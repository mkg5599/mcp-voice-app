import "server-only";

import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider, startObservation, type LangfuseAgent } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { GenerateContentResponseUsageMetadata } from "@google/genai";
import { config } from "./config";

/**
 * Tracing with Langfuse, built on OpenTelemetry. One chat message is one trace: an
 * agent step holding every model call and tool call, with times, tokens and errors.
 *
 * Without Langfuse keys nothing is set up, and the calls below do nothing.
 */
const processor =
  config.tracing.publicKey && config.tracing.secretKey
    ? new LangfuseSpanProcessor({
        publicKey: config.tracing.publicKey,
        secretKey: config.tracing.secretKey,
        baseUrl: config.tracing.baseUrl,
        environment: config.tracing.environment,
      })
    : null;

// Kept separate from OpenTelemetry's global provider, so only the agent's own steps are sent.
if (processor) setLangfuseTracerProvider(new NodeTracerProvider({ spanProcessors: [processor] }));

export function startTurnTrace(input: unknown, metadata: Record<string, unknown>): LangfuseAgent {
  return startObservation("chat-turn", { input: content(input), metadata }, { asType: "agent" });
}

/**
 * Anything a shopper wrote, or that repeats it. Left out of traces unless TRACE_MESSAGES=true,
 * because traces are stored by another company.
 */
export function content<T>(value: T): T | undefined {
  return config.tracing.messages ? value : undefined;
}

/** Gemini bills thinking as output, but reports it separately. */
export function tokenUsage(u: GenerateContentResponseUsageMetadata | undefined): Record<string, number> | undefined {
  if (!u) return undefined;
  const input = u.promptTokenCount ?? 0;
  const output = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  return { input, output, total: input + output };
}

/** Sends finished traces. Call it before the function can be frozen. Never throws. */
export async function flushTraces(): Promise<void> {
  try {
    await processor?.forceFlush();
  } catch (err) {
    console.error(JSON.stringify({ evt: "trace_flush_failed", detail: String(err).slice(0, 300) }));
  }
}
