# Tracing

A trace is a timeline of one answer: every model call and tool call, with how long it took, how many tokens it
used and whether it failed. Traces go to [Langfuse](https://langfuse.com) through OpenTelemetry.

Code: `frontend/src/lib/tracing.ts`, called from `agent.ts` and `agentSteps.ts` in the same folder.

## Turn it on

1. Create a Langfuse project and an API key pair.
2. Set these in `frontend/.env.local`, and in the frontend's Vercel project settings for the live site:

   ```
   LANGFUSE_PUBLIC_KEY=your-project-id
   LANGFUSE_SECRET_KEY=sk-lf-...
   LANGFUSE_BASE_URL=https://cloud.langfuse.com
   ```

   `LANGFUSE_BASE_URL` has to match the region of your project. The US region is `https://us.cloud.langfuse.com`.
   Langfuse now uses the project ID as the public key. Older projects may have one that starts with `pk-lf-`.
3. Restart the frontend and ask a question. The trace is called `chat-turn`.

Without the keys, nothing is recorded or sent.

## What is recorded

| Step | Type | Details |
|------|------|---------|
| `chat-turn` | agent | The whole answer: number of model calls, and the error if it failed or was stopped |
| `call-model` | generation | Model version, time to first output, input and output tokens, finish reason, tools requested. An empty reply is marked as a warning |
| The tool's name | tool | How results were found (`semantic`, `keyword_fallback`, ...), number of results, error |

Output tokens include Gemini's thinking tokens, which are billed as output. Langfuse works out the cost from the
model name and tokens. If cost is missing, add a price for that model in the Langfuse project's settings.

## Shoppers' messages

What shoppers write, tool arguments, tool results and the agent's answers are **not** sent by default, because
Langfuse stores them outside this app. `TRACE_MESSAGES=true` includes them. That's useful on your own computer;
on the public site, tell visitors first.

Error messages are always recorded.

## When traces are sent

The chat route sends the trace with Next.js `after()`, once the reply has finished. The shopper doesn't wait for
it, and Vercel keeps the function running until it's sent. If Langfuse is down, the chat still works.
