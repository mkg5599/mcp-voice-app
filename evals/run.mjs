#!/usr/bin/env node
/**
 * Answer tests: asks the running app each question in cases.json several times and
 * reports how often the answer is right. Goes through /api/chat, so it doesn't
 * depend on how the agent is built. No dependencies.
 *
 *   node evals/run.mjs                 every question, 3 times each
 *   node evals/run.mjs portland belt   only questions whose id contains one of these
 *   TRIALS=1 PAUSE_MS=5000 node evals/run.mjs
 *   APP_URL=http://localhost:3001 node evals/run.mjs
 */
import { readFile, writeFile } from "node:fs/promises";
import { grade } from "./grade.mjs";

const BASE = (process.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const TRIALS = positiveInt("TRIALS", 3);
const PAUSE_MS = Number(process.env.PAUSE_MS ?? 0);
const TIMEOUT_MS = 90_000;

class AppLimitError extends Error {
  message = "the app's own rate limit";
}

function positiveInt(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1) stop(`${name} must be a whole number of 1 or more.`);
  return value;
}

function stop(message) {
  console.error(message);
  process.exit(1);
}

async function loadCatalog() {
  let res;
  try {
    res = await fetch(`${BASE}/api/products`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    stop(`Couldn't reach the app at ${BASE}. Start the backend and the frontend first.`);
  }
  if (!res.ok) stop(`The app couldn't load the catalog (HTTP ${res.status}). Is the backend running?`);
  return (await res.json()).products;
}

/** Sends one question and reads the NDJSON stream. Throws if there's no complete answer to grade. */
async function ask(c) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [...(c.history ?? []), { role: "user", content: c.ask }] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.text();
  // The app's own limit, not Gemini's (that one arrives inside the stream): every later question would fail too.
  if (res.status === 429) throw new AppLimitError();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);

  const events = body.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const failed = events.find((e) => e.type === "error");
  // The agent's own "I have no answer" is a wrong answer, not a question that couldn't run.
  const gaveUp = failed?.code === "empty_answer";
  if (failed && !gaveUp) throw new Error(failed.code);
  const done = events.find((e) => e.type === "done");
  if (!done && !gaveUp) throw new Error("the stream ended before the answer was finished");
  return {
    answer: gaveUp ? "" : events.filter((e) => e.type === "text").map((e) => e.delta).join(""),
    tools: events.filter((e) => e.type === "tool_call").map((e) => ({ name: e.name, args: e.args })),
    model: done?.model,
    latency_ms: done?.latency_ms,
    steps: done?.steps,
  };
}

const only = process.argv.slice(2);
const allCases = JSON.parse(await readFile(new URL("./cases.json", import.meta.url), "utf8"));
const cases = only.length ? allCases.filter((c) => only.some((part) => c.id.includes(part))) : allCases;
if (!cases.length) stop(`No question id contains: ${only.join(", ")}`);

const catalog = await loadCatalog();
console.log(`${cases.length} questions, ${TRIALS} times each, ${catalog.length} products, ${BASE}\n`);

const results = [];
let limited = false;
for (const c of cases) {
  if (limited) break;
  const mine = [];
  for (let trial = 1; trial <= TRIALS; trial++) {
    if (PAUSE_MS && (results.length || mine.length)) await new Promise((r) => setTimeout(r, PAUSE_MS));
    try {
      const reply = await ask(c);
      const problems = grade(c, reply.answer, catalog);
      mine.push({ id: c.id, trial, status: problems.length ? "fail" : "pass", problems, ask: c.ask, ...reply });
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      mine.push({ id: c.id, trial, status: "error", problems: [problem], ask: c.ask });
      if (err instanceof AppLimitError) {
        limited = true;
        break;
      }
    }
  }
  results.push(...mine);
  const passed = mine.filter((r) => r.status === "pass").length;
  const graded = mine.filter((r) => r.status !== "error").length;
  const bad = mine.find((r) => r.status === "fail") ?? mine.find((r) => r.status === "error");
  console.log(`${passed}/${graded}  ${c.id}${bad ? `  <- ${bad.problems.join("; ")}` : ""}`);
}

const count = (status) => results.filter((r) => r.status === status).length;
const graded = count("pass") + count("fail");
const rate = graded ? ` (${((100 * count("pass")) / graded).toFixed(1)}%)` : "";
console.log(`\n${count("pass")} of ${graded} answers passed${rate}. ${count("error")} couldn't run.`);

const run = {
  finished_at: new Date().toISOString(),
  app: BASE,
  models: [...new Set(results.map((r) => r.model).filter(Boolean))],
  products: catalog.length,
  trials: TRIALS,
  passed: count("pass"),
  failed: count("fail"),
  errors: count("error"),
  results,
};
const out = new URL("./latest.json", import.meta.url);
await writeFile(out, `${JSON.stringify(run, null, 2)}\n`);
console.log("Every answer is in evals/latest.json.");
if (limited) {
  console.error(
    "\nStopped early: the app's own rate limit was reached. For local runs, set RATE_LIMIT_CHAT=0/1 and " +
      "RATE_LIMIT_CHAT_GLOBAL=0/1 in frontend/.env.local and restart the frontend.",
  );
}
if (limited || !graded) process.exitCode = 1;
