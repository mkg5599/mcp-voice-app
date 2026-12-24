import "server-only";

import type { Content, Part } from "@google/genai";
import { runGraph } from "./agentGraph";
import { ANSWER_NOW, callModel, errorText, runTool, type Emit, type Mcp, type TurnContext } from "./agentSteps";
import type { ChatTurn } from "./chatTypes";
import { config } from "./config";
import { connectMcp, listMcpTools, toFunctionDeclarations } from "./mcpClient";
import { content, startTurnTrace } from "./tracing";

/** `answer` is empty if the model never gave one. */
export interface TurnResult {
  answer: string;
  steps: number;
}

/**
 * Answers one chat message. The model streams text and/or requests tool calls; tools run on
 * the MCP server; results go back to the model until it answers in plain text (or the step
 * cap is reached). Every step is emitted as an event for the UI.
 *
 * The model sometimes ends a turn with neither text nor tool calls, mostly on the last
 * step, where tools are off. It then gets one extra call that asks for the answer; if
 * that is empty too, the turn ends with an `empty_answer` error instead of a blank reply.
 */
export async function runAgent(history: ChatTurn[], emit: Emit, signal: AbortSignal): Promise<void> {
  const t0 = Date.now();
  const engine = config.agentEngine;
  const trace = startTurnTrace(history, { turns: history.length, engine });
  let mcp: Mcp | undefined;
  try {
    mcp = await connectMcp();
    const functionDeclarations = toFunctionDeclarations(await listMcpTools(mcp));
    const contents: Content[] = history.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.content }],
    }));

    const run = engine === "graph" ? runGraph : runLoop;
    const { answer, steps } = await run({ mcp, functionDeclarations, signal, trace }, contents, emit);

    trace.update({ output: content(answer), metadata: { steps } });
    if (answer) {
      emit({ type: "done", model: config.chatModel, latency_ms: Date.now() - t0, steps });
    } else {
      trace.update({ level: "ERROR", statusMessage: "empty_answer" });
      emit({
        type: "error",
        code: "empty_answer",
        message: "I couldn't put an answer together this time. Any products I found are still shown. Please try again.",
      });
    }
  } catch (err) {
    if (signal.aborted) trace.update({ level: "WARNING", statusMessage: "stopped by the shopper" });
    else trace.update({ level: "ERROR", statusMessage: errorText(err) });
    throw err;
  } finally {
    trace.end();
    await mcp?.close().catch(() => {});
  }
}

/** The original hand-written loop, kept until the graph passes the same answer tests. */
async function runLoop(turn: TurnContext, contents: Content[], emit: Emit): Promise<TurnResult> {
  let retrying = false;
  for (let step = 1; ; step++) {
    const allowTools = !retrying && step < config.maxAgentSteps;
    const reply = await callModel(turn, { contents, allowTools, step }, emit);

    if (reply.calls.length === 0) {
      const answer = reply.text.trim();
      if (answer || retrying) return { answer, steps: step };
      retrying = true;
      // Drop the empty turn and add the request to the last user turn, so roles keep alternating.
      contents.at(-1)?.parts?.push({ text: ANSWER_NOW });
      continue;
    }

    contents.push({ role: "model", parts: reply.parts });
    const responses: Part[] = [];
    for (const [i, call] of reply.calls.entries()) {
      const id = call.id ?? `${step}-${i}-${call.name ?? "unknown"}`;
      responses.push(await runTool(turn, { call, id }, emit));
    }
    contents.push({ role: "user", parts: responses });
  }
}
