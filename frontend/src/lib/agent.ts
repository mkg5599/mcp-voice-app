import "server-only";

import {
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
import type { ChatEvent, ChatTurn } from "./chatTypes";
import { config } from "./config";
import { gemini } from "./gemini";
import { connectMcp, listMcpTools, toFunctionDeclarations, toolResultPayload } from "./mcpClient";
import { content, startTurnTrace, tokenUsage } from "./tracing";
import type { Product } from "../types/product";

const SYSTEM_PROMPT = `You are a friendly, concise shopping assistant for a small apparel and accessories store.

How to work:
- Use the catalog tools for anything about products. Never invent products, prices, colors, sizes or stock locations.
- Prefer semantic_product_search for descriptive requests; add its filters (max_price, colors, city, tags) when the shopper states them.
- Use search_products for pure attribute filters, list_products for "show everything", and get_product for one item's details (sizes, materials).
- You may call several tools, e.g. search, then get_product for the top matches before comparing.
- If nothing matches, say so and suggest the closest alternatives the tools returned.

How to answer:
- The interface already shows product cards for every tool result, so don't repeat every field. Highlight the 1-3 best matches by name with price and why they fit.
- Keep replies short (2-6 sentences or a brief list) and use Markdown sparingly. Prices are in USD.
- Replies may be read aloud, so avoid tables and long lists.`;

/** Added to the conversation when the model stops without saying anything. */
const ANSWER_NOW = "Reply to the shopper now, in plain text, using only the results above. If nothing matches, say so.";

type Emit = (e: ChatEvent) => void;
type Mcp = Awaited<ReturnType<typeof connectMcp>>;

/**
 * Agent loop: the model streams text and/or requests tool calls; tools run on the
 * MCP server; results go back to the model until it answers in plain text (or
 * the step cap is reached). Every step is emitted as an event for the UI.
 *
 * The model sometimes ends a turn with neither text nor tool calls, mostly on the last
 * step, where tools are off. It then gets one extra call that asks for the answer; if
 * that is empty too, the turn ends with an `empty_answer` error instead of a blank reply.
 */
export async function runAgent(history: ChatTurn[], emit: Emit, signal: AbortSignal): Promise<void> {
  const t0 = Date.now();
  const trace = startTurnTrace(history, { turns: history.length });
  let steps = 0;
  let mcp: Mcp | undefined;
  try {
    mcp = await connectMcp();
    const functionDeclarations = toFunctionDeclarations(await listMcpTools(mcp));

    const contents: Content[] = history.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.content }],
    }));

    let retrying = false;
    for (let step = 0; step < config.maxAgentSteps || retrying; step++) {
      steps = step + 1;
      const allowTools = !retrying && step < config.maxAgentSteps - 1;
      const turn = await callModel({ contents, functionDeclarations, allowTools, step: steps, emit, signal, trace });

      if (turn.calls.length === 0) {
        if (turn.text.trim()) {
          trace.update({ output: content(turn.text) });
          break;
        }
        const { finishReason } = turn;
        console.warn(JSON.stringify({ evt: "empty_model_turn", step: steps, finish_reason: finishReason, retrying }));
        if (retrying) {
          trace.update({ level: "ERROR", statusMessage: "empty_answer" });
          emit({
            type: "error",
            code: "empty_answer",
            message: "I couldn't put an answer together this time. Any products I found are still shown. Please try again.",
          });
          return;
        }
        retrying = true;
        // Drop the empty turn and add the request to the last user turn, so roles keep alternating.
        contents.at(-1)?.parts?.push({ text: ANSWER_NOW });
        continue;
      }

      contents.push({ role: "model", parts: turn.parts });
      const responses: Part[] = [];
      for (const [i, call] of turn.calls.entries()) {
        const id = call.id ?? `${step}-${i}-${call.name ?? "unknown"}`;
        responses.push(await runTool({ mcp, call, id, emit, signal, trace }));
      }
      contents.push({ role: "user", parts: responses });
    }

    emit({ type: "done", model: config.chatModel, latency_ms: Date.now() - t0, steps });
  } catch (err) {
    if (signal.aborted) trace.update({ level: "WARNING", statusMessage: "stopped by the shopper" });
    else trace.update({ level: "ERROR", statusMessage: errorText(err) });
    throw err;
  } finally {
    trace.update({ metadata: { steps } }).end();
    await mcp?.close().catch(() => {});
  }
}

interface ModelTurn {
  /** Every part verbatim (including thought signatures), as multi-step tool use needs them sent back. */
  parts: Part[];
  calls: FunctionCall[];
  text: string;
  finishReason?: FinishReason;
}

/** One model call: streams its text to the shopper and collects the tools it asks for. */
async function callModel(opts: {
  contents: Content[];
  functionDeclarations: FunctionDeclaration[];
  allowTools: boolean;
  step: number;
  emit: Emit;
  signal: AbortSignal;
  trace: LangfuseAgent;
}): Promise<ModelTurn> {
  const { contents, functionDeclarations, allowTools, step, emit, signal, trace } = opts;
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
        abortSignal: signal,
      },
    });

    let started = false;
    for await (const chunk of stream) {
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
    }
    span.update({
      output: content(turn.parts),
      metadata: { finish_reason: turn.finishReason, tools_requested: turn.calls.map((c) => c.name) },
    });
    return turn;
  } catch (err) {
    span.update({ level: signal.aborted ? "WARNING" : "ERROR", statusMessage: errorText(err) });
    throw err;
  } finally {
    span.update({ usageDetails: tokenUsage(usage) }).end();
  }
}

/** One tool call on the MCP server. A failure goes back to the model as an error result, so it can adapt. */
async function runTool(opts: {
  mcp: Mcp;
  call: FunctionCall;
  id: string;
  emit: Emit;
  signal: AbortSignal;
  trace: LangfuseAgent;
}): Promise<Part> {
  const { mcp, call, id, emit, signal, trace } = opts;
  const name = call.name ?? "unknown";
  const args = (call.args ?? {}) as Record<string, unknown>;
  const span = trace.startObservation(name, { input: content(args) }, { asType: "tool" });
  emit({ type: "tool_call", id, name, args });

  let payload: Record<string, unknown>;
  try {
    const result = await mcp.callTool({ name, arguments: args }, undefined, { signal });
    payload = toolResultPayload(result);
    emit(toolResultEvent(id, name, payload));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    payload = { error: message };
    emit({ type: "tool_result", id, name, ok: false, error: message });
  }

  if (typeof payload.error === "string") span.update({ level: "ERROR", statusMessage: payload.error.slice(0, 500) });
  span.update({ output: content(payload), metadata: { method: payload.method, count: payload.count } }).end();
  return { functionResponse: { id: call.id, name, response: payload } };
}

function errorText(err: unknown): string {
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
