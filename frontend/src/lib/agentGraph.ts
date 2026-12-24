import "server-only";

import type { Content, FunctionCall, Part } from "@google/genai";
import { END, ReducedValue, START, StateGraph, StateSchema, type GraphNode } from "@langchain/langgraph";
import { z } from "zod";
import { ANSWER_NOW, callModel, runTool, type Emit, type TurnContext } from "./agentSteps";
import type { ChatEvent } from "./chatTypes";
import { config } from "./config";
import { canRetryModel } from "./errors";

/**
 * The agent as a LangGraph graph:
 *
 *   START -> ask_gemini -> run_tools -> ask_gemini -> ... -> END
 *
 * `ask_gemini` goes to `run_tools` when Gemini asks for tools, back to itself once if the
 * reply was empty, and to END when there's an answer.
 *
 * A failed Gemini call is tried once more, unless its text already reached the shopper. A failed
 * tool is tried once more inside `run_tools`; if the catalog stays unreachable, Gemini answers
 * without it instead of asking again.
 */
const State = new StateSchema({
  /** The conversation in Gemini's format. Each node adds to it. */
  contents: new ReducedValue(
    z.custom<Content[]>().default(() => []),
    { inputSchema: z.custom<Content[]>(), reducer: (all: Content[], added: Content[]) => [...all, ...added] },
  ),
  /** Tools Gemini asked for in its last reply. */
  calls: z.custom<FunctionCall[]>().default(() => []),
  /** Model calls so far. Our own cap: LangGraph's built-in limit fails with an error, ours ends with an answer. */
  steps: z.number().default(0),
  /** Empty replies so far. The first gets one retry, with tools off. */
  emptyReplies: z.number().default(0),
  /** A tool call failed even on its second try, so the next reply is the last one. */
  catalogDown: z.boolean().default(false),
  answer: z.string().default(""),
});

/** `answer` is empty if the model never gave one. */
export interface TurnResult {
  answer: string;
  steps: number;
}

/** Per-message objects that aren't part of the conversation, so they stay out of the state. */
const Context = z.object({ turn: z.custom<TurnContext>() });

type Node = GraphNode<typeof State, z.infer<typeof Context>>;

const askGemini: Node = async (state, { context, writer }) => {
  const step = state.steps + 1;
  const retrying = state.emptyReplies > 0;
  const allowTools = !retrying && !state.catalogDown && step < config.maxAgentSteps;
  // With the catalog down, Gemini tends to reply with nothing unless it is asked for an answer.
  const contents = retrying || state.catalogDown ? withAnswerRequest(state.contents) : state.contents;
  const reply = await callModel(context!.turn, { contents, allowTools, step }, writer as Emit);

  const answer = reply.calls.length === 0 ? reply.text.trim() : "";
  const empty = reply.calls.length === 0 && !answer;
  return {
    // An empty turn is dropped: Gemini rejects a conversation that contains one.
    contents: empty ? [] : [{ role: "model", parts: reply.parts }],
    calls: reply.calls,
    steps: step,
    emptyReplies: state.emptyReplies + (empty ? 1 : 0),
    answer,
  };
};

const runTools: Node = async (state, { context, writer }) => {
  const responses: Part[] = [];
  let catalogDown = false;
  for (const [i, call] of state.calls.entries()) {
    const id = call.id ?? `${state.steps - 1}-${i}-${call.name ?? "unknown"}`;
    const { response, unreachable } = await runTool(context!.turn, { call, id }, writer as Emit);
    responses.push(response);
    catalogDown ||= unreachable;
  }
  return { contents: [{ role: "user", parts: responses }], calls: [], catalogDown };
};

/** The conversation with a request for an answer added to the last user turn, so roles keep alternating. */
function withAnswerRequest(contents: Content[]): Content[] {
  const last = contents.at(-1);
  return last ? [...contents.slice(0, -1), { ...last, parts: [...(last.parts ?? []), { text: ANSWER_NOW }] }] : contents;
}

const graph = new StateGraph(State, Context)
  .addNode("ask_gemini", askGemini, {
    // The only retry for Gemini: its own library retries nothing unless `retryOptions` is set.
    retryPolicy: { maxAttempts: 2, initialInterval: 500, retryOn: canRetryModel },
  })
  .addNode("run_tools", runTools)
  .addEdge(START, "ask_gemini")
  .addConditionalEdges(
    "ask_gemini",
    (state) => {
      if (state.calls.length > 0) return "run_tools";
      return !state.answer && state.emptyReplies < 2 ? "ask_gemini" : END;
    },
    ["run_tools", "ask_gemini", END],
  )
  .addEdge("run_tools", "ask_gemini")
  .compile();

export async function runGraph(turn: TurnContext, contents: Content[], emit: Emit): Promise<TurnResult> {
  // The stop signal goes to the nodes, not to LangGraph, so a stopped step still closes its trace.
  const stream = await graph.stream(
    { contents },
    {
      context: { turn },
      streamMode: ["custom", "values"],
      // Two nodes per model call, plus the retry: high enough that our own cap always comes first.
      recursionLimit: 2 * config.maxAgentSteps + 5,
    },
  );
  let result: TurnResult = { answer: "", steps: 0 };
  for await (const [mode, chunk] of stream) {
    if (mode === "custom") emit(chunk as ChatEvent);
    else result = { answer: chunk.answer, steps: chunk.steps };
  }
  return result;
}
