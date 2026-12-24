import "server-only";

import type { Content } from "@google/genai";
import { runGraph } from "./agentGraph";
import { errorText, type Emit, type Mcp } from "./agentSteps";
import type { ChatTurn } from "./chatTypes";
import { config } from "./config";
import { describeError, TurnTimeoutError } from "./errors";
import { openCatalog, toFunctionDeclarations } from "./mcpClient";
import { content, startTurnTrace } from "./tracing";

/**
 * Answers one chat message. The model streams text and/or requests tool calls; tools run on
 * the MCP server; results go back to the model until it answers in plain text (or the step
 * cap is reached). Every step is emitted as an event for the UI. The steps are in agentGraph.ts.
 *
 * The model sometimes ends a turn with neither text nor tool calls, mostly on the last
 * step, where tools are off. It then gets one extra call that asks for the answer; if
 * that is empty too, the turn ends with an `empty_answer` error instead of a blank reply.
 *
 * Failures end the turn with an `error` event, except when the shopper pressed stop.
 */
export async function runAgent(history: ChatTurn[], send: Emit, stopped: AbortSignal): Promise<void> {
  const t0 = Date.now();
  const trace = startTurnTrace(history, { turns: history.length });
  let mcp: Mcp | undefined;
  let productsShown = false;
  const emit: Emit = (e) => {
    if (e.type === "tool_result" && e.products?.length) productsShown = true;
    send(e);
  };
  const fail = (code: string, message: string) =>
    emit({ type: "error", code, message: productsShown ? `${message} The products I found are still shown.` : message });

  const deadline = AbortSignal.timeout(config.timeouts.turn);
  const signal = AbortSignal.any([stopped, deadline]);
  try {
    const catalog = await openCatalog(signal);
    mcp = catalog.mcp;
    const functionDeclarations = toFunctionDeclarations(catalog.tools);
    const contents: Content[] = history.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.content }],
    }));

    const { answer, steps } = await runGraph({ mcp, functionDeclarations, signal, trace }, contents, emit);

    trace.update({ output: content(answer), metadata: { steps } });
    if (answer) {
      emit({ type: "done", model: config.chatModel, latency_ms: Date.now() - t0, steps });
    } else {
      trace.update({ level: "ERROR", statusMessage: "empty_answer" });
      fail("empty_answer", "I couldn't put an answer together this time. Please try again.");
    }
  } catch (cause) {
    if (stopped.aborted) {
      trace.update({ level: "WARNING", statusMessage: "stopped by the shopper" });
      return;
    }
    const err = deadline.aborted ? new TurnTimeoutError() : cause;
    const { code, message } = describeError(err);
    trace.update({ level: "ERROR", statusMessage: errorText(err) });
    console.error(JSON.stringify({ evt: "chat_error", code, detail: errorText(err) }));
    fail(code, message);
  } finally {
    trace.end();
    await mcp?.close().catch(() => {});
  }
}
