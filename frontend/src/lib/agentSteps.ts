import "server-only";

import {
  ApiError,
  FunctionCallingConfigMode,
  ThinkingLevel,
  type Content,
  type FinishReason,
  type FunctionCall,
  type FunctionDeclaration,
  type GenerateContentResponseUsageMetadata,
  type Part,
} from "@google/genai";
import type { LangfuseAgent } from "@langfuse/tracing";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ChatEvent } from "./chatTypes";
import { config } from "./config";
import { canRetryTool, ModelError } from "./errors";
import { gemini } from "./gemini";
import { toolResultPayload, type openCatalog } from "./mcpClient";
import { content, tokenUsage } from "./tracing";
import type { Product } from "../types/product";

/** The two things the agent does, ask Gemini and run a tool. agentGraph.ts decides what happens next. */

const SYSTEM_PROMPT = `You are a friendly, concise shopping assistant for a small apparel and accessories store.

How to work:
- Use the catalog tools for anything about products. Never invent products, prices, colors, sizes or stock locations.
- Prefer semantic_product_search for descriptive requests; add its filters (max_price, colors, city, tags) when the shopper states them.
- Use search_products for pure attribute filters, list_products for "show everything", and get_product for one item's details (sizes, materials).
- You may call several tools, e.g. search, then get_product for the top matches before comparing.
- If a tool returns an error, tell the shopper you couldn't check that part of the catalog. Don't treat it as "nothing matches".
- If nothing matches, say so and suggest the closest alternatives the tools returned.

How to answer:
- The interface already shows product cards for every tool result, so don't repeat every field. Highlight the 1-3 best matches by name with price and why they fit.
- Keep replies short (2-6 sentences or a brief list) and use Markdown sparingly. Prices are in USD.
- Replies may be read aloud, so avoid tables and long lists.`;

/** Added to the conversation when the model stops without saying anything. */
export const ANSWER_NOW = "Reply to the shopper now, in plain text, using only the results above. If nothing matches, or a tool failed, say so.";

export type Emit = (e: ChatEvent) => void;
export type Mcp = Awaited<ReturnType<typeof openCatalog>>["mcp"];

/** What every step of one chat message needs, besides the conversation itself. */
export interface TurnContext {
  mcp: Mcp;
  functionDeclarations: FunctionDeclaration[];
  signal: AbortSignal;
  trace: LangfuseAgent;
}

export interface ModelTurn {
  /** Every part verbatim (including thought signatures), as multi-step tool use needs them sent back. */
  parts: Part[];
  calls: FunctionCall[];
  text: string;
  finishReason?: FinishReason;
}

/**
 * One model call: streams its text to the shopper and collects the tools it asks for.
 * It fails if Gemini goes silent for too long; the graph decides whether to try again.
 */
export async function callModel(
  { functionDeclarations, signal, trace }: TurnContext,
  { contents, allowTools, step }: { contents: Content[]; allowTools: boolean; step: number },
  emit: Emit,
): Promise<ModelTurn> {
  const span = trace.startObservation(
    "call-model",
    {
      model: config.chatModel,
      input: content([...contents]),
      modelParameters: { thinking_level: config.thinkingLevel || "default", tools: allowTools ? "auto" : "none" },
      metadata: { step },
    },
    { asType: "generation" },
  );
  const turn: ModelTurn = { parts: [], calls: [], text: "" };
  let usage: GenerateContentResponseUsageMetadata | undefined;
  const silence = silenceLimit(config.timeouts.model);
  try {
    const stream = await gemini().models.generateContentStream({
      model: config.chatModel,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        tools: [{ functionDeclarations }],
        toolConfig: {
          functionCallingConfig: {
            mode: allowTools ? FunctionCallingConfigMode.AUTO : FunctionCallingConfigMode.NONE,
          },
        },
        ...(config.thinkingLevel ? { thinkingConfig: { thinkingLevel: config.thinkingLevel as ThinkingLevel } } : {}),
        abortSignal: AbortSignal.any([signal, silence.signal]),
      },
    });

    let started = false;
    for await (const chunk of stream) {
      silence.reset();
      if (!started) {
        started = true;
        // The alias ("gemini-flash-latest") has no price of its own; the resolved version does.
        span.update({ completionStartTime: new Date(), model: chunk.modelVersion ?? config.chatModel });
      }
      usage = chunk.usageMetadata ?? usage;
      const candidate = chunk.candidates?.[0];
      turn.finishReason = candidate?.finishReason ?? turn.finishReason;
      for (const part of candidate?.content?.parts ?? []) {
        turn.parts.push(part);
        // With tools off, a requested call can't run; treat it as no answer.
        if (part.functionCall) {
          if (allowTools) turn.calls.push(part.functionCall);
        } else if (part.text && !part.thought) {
          turn.text += part.text;
          emit({ type: "text", delta: part.text });
        }
      }
    }
    if (turn.calls.length === 0 && !turn.text.trim()) {
      span.update({ level: "WARNING", statusMessage: "empty reply" });
      console.warn(JSON.stringify({ evt: "empty_model_turn", step, finish_reason: turn.finishReason }));
    }
    span.update({
      output: content(turn.parts),
      metadata: { finish_reason: turn.finishReason, tools_requested: turn.calls.map((c) => c.name) },
    });
    return turn;
  } catch (cause) {
    const err = signal.aborted ? cause : modelError(cause, { textSent: turn.text !== "", silent: silence.signal.aborted });
    span.update({ level: signal.aborted ? "WARNING" : "ERROR", statusMessage: errorText(err) });
    throw err;
  } finally {
    silence.stop();
    span.update({ usageDetails: tokenUsage(usage) }).end();
  }
}

/** Aborts its signal when `reset` hasn't been called for `ms`. */
function silenceLimit(ms: number) {
  const controller = new AbortController();
  const start = () => setTimeout(() => controller.abort(), ms);
  let timer = start();
  return {
    signal: controller.signal,
    reset: () => {
      clearTimeout(timer);
      timer = start();
    },
    stop: () => clearTimeout(timer),
  };
}

function modelError(cause: unknown, { textSent, silent }: { textSent: boolean; silent: boolean }): unknown {
  if (textSent) return new ModelError("cut_off", cause);
  if (silent) return new ModelError("timeout", cause);
  return cause instanceof ApiError ? cause : new ModelError("connection", cause);
}

/**
 * The request to the MCP server, with a time limit per try and one retry. Not a LangGraph
 * retry: once those run out they fail the whole graph, and here Gemini should still answer.
 */
async function callTool({ mcp, signal }: TurnContext, name: string, args: Record<string, unknown>) {
  for (let attempt = 1; ; attempt++) {
    try {
      const options = { signal, timeout: config.timeouts.tool };
      return toolResultPayload(await mcp.callTool({ name, arguments: args }, undefined, options));
    } catch (err) {
      if (attempt === 2 || signal.aborted || !canRetryTool(err)) throw err;
      console.warn(JSON.stringify({ evt: "tool_retry", name, detail: errorText(err) }));
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

export interface ToolTurn {
  response: Part;
  /** The catalog couldn't be reached, even on the second try. A tool that answers with an error did respond. */
  unreachable: boolean;
}

/** One tool call. A failure goes back to the model as an error result, so it can tell the shopper. */
export async function runTool(
  turnCtx: TurnContext,
  { call, id }: { call: FunctionCall; id: string },
  emit: Emit,
): Promise<ToolTurn> {
  const name = call.name ?? "unknown";
  const args = (call.args ?? {}) as Record<string, unknown>;
  const span = turnCtx.trace.startObservation(name, { input: content(args) }, { asType: "tool" });
  emit({ type: "tool_call", id, name, args });

  let payload: Record<string, unknown>;
  let unreachable = false;
  try {
    payload = await callTool(turnCtx, name, args);
    if (typeof payload.error === "string") span.update({ level: "ERROR", statusMessage: payload.error.slice(0, 500) });
  } catch (err) {
    unreachable = true;
    const timedOut = err instanceof McpError && err.code === ErrorCode.RequestTimeout;
    payload = { error: timedOut ? "The catalog took too long to answer" : "The catalog couldn't be reached" };
    span.update({ level: turnCtx.signal.aborted ? "WARNING" : "ERROR", statusMessage: errorText(err) });
    if (!turnCtx.signal.aborted) console.error(JSON.stringify({ evt: "tool_failed", name, detail: errorText(err) }));
  }
  emit(toolResultEvent(id, name, payload));
  span.update({ output: content(payload), metadata: { method: payload.method, count: payload.count } }).end();
  return { response: { functionResponse: { id: call.id, name, response: payload } }, unreachable };
}

export function errorText(err: unknown): string {
  return String(err).slice(0, 500);
}

function toolResultEvent(id: string, name: string, payload: Record<string, unknown>): ChatEvent {
  if (typeof payload.error === "string") {
    return { type: "tool_result", id, name, ok: false, error: payload.error };
  }
  // Product tools return {count, products, method}; get_product returns one product.
  const products = Array.isArray(payload.products)
    ? (payload.products as Product[])
    : typeof payload.id === "number" && typeof payload.name === "string"
      ? [payload as unknown as Product]
      : undefined;
  return {
    type: "tool_result",
    id,
    name,
    ok: true,
    method: typeof payload.method === "string" ? payload.method : undefined,
    count: products?.length,
    products,
  };
}
