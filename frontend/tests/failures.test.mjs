// Breaks Gemini and the MCP server on purpose and checks what the shopper gets from /api/chat.
// Runs the production build against local stand-ins, so it needs no key: npm run build && npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const HOODIE = { id: 1, name: "Classic Black Hoodie", price: 39.9 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the stand-ins do with each request, in order. The last entry repeats. */
let gemini, tool, connect;
let geminiRequests, toolCalls, connects;
beforeEach(() => {
  [gemini, tool, connect] = [[say("Hello.")], [found], [ok]];
  [geminiRequests, toolCalls, connects] = [[], 0, 0];
});
const next = (script, n) => script[Math.min(n, script.length) - 1];

// Gemini
const chunk = (...parts) => `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts } }] })}\r\n\r\n`;
const say = (...texts) => (res) => res.end(texts.map((text) => chunk({ text })).join(""));
const search = (res) => res.end(chunk({ functionCall: { name: "search_products", args: { colors: ["black"] } } }));
const status = (code) => (res) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code, message: "planned failure" } }));
};
const silent = () => {};
const drop = (res) => res.destroy();
const breakAfter = (text) => async (res) => {
  res.write(chunk({ text }));
  await sleep(50);
  res.destroy();
};
const silentAfter = (text) => (res) => res.write(chunk({ text }));
const thinkForever = async (res) => {
  while (!res.destroyed) {
    res.write(chunk({ text: "hmm", thought: true }));
    await sleep(100);
  }
};

// MCP server
const ok = (reply) => reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stand-in", version: "1" } });
const found = (reply) => reply({ content: [], structuredContent: { count: 1, products: [HOODIE], method: "filter" } });
const refuse = (reply) => reply({ content: [{ type: "text", text: "No product with id 999" }], isError: true });
const crash = (_reply, res) => res.writeHead(500).end();

const read = async (req) => JSON.parse(Buffer.concat(await req.toArray()).toString() || "{}");

const geminiServer = http.createServer(async (req, res) => {
  geminiRequests.push(await read(req));
  res.setHeader("content-type", "text/event-stream");
  next(gemini, geminiRequests.length)(res);
});

const mcpServer = http.createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  const { id, method } = await read(req);
  const reply = (result) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  };
  if (method === "initialize") return next(connect, ++connects)(reply, res);
  if (method === "tools/list") return reply({ tools: [{ name: "search_products", inputSchema: { type: "object" } }] });
  if (method === "tools/call") return next(tool, ++toolCalls)(reply, res);
  res.writeHead(202).end();
});

let app, appUrl;
before(async () => {
  for (const server of [geminiServer, mcpServer]) await once(server.listen(0, "127.0.0.1"), "listening");
  const probe = http.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  appUrl = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      GEMINI_API_KEY: "stand-in",
      GEMINI_BASE_URL: `http://127.0.0.1:${geminiServer.address().port}`,
      BACKEND_INTERNAL_URL: `http://127.0.0.1:${mcpServer.address().port}`,
      RATE_LIMIT_CHAT: "0/1",
      RATE_LIMIT_CHAT_GLOBAL: "0/1",
      LANGFUSE_PUBLIC_KEY: "",
      LANGFUSE_SECRET_KEY: "",
      TOOL_TIMEOUT_MS: "400",
      MODEL_TIMEOUT_MS: "600",
      TURN_TIMEOUT_MS: "5000",
    },
  });
  for (let i = 0; ; i++) {
    if (await fetch(appUrl).then((r) => r.ok, () => false)) return;
    assert.ok(i < 100 && app.exitCode === null, "the app didn't start; run `npm run build` first");
    await sleep(200);
  }
});
after(() => {
  app?.kill();
  for (const server of [geminiServer, mcpServer]) {
    server.close();
    server.closeAllConnections();
  }
});

const post = (signal) =>
  fetch(`${appUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Black hoodies?" }] }),
    signal,
  });

async function ask() {
  const events = (await (await post()).text()).trim().split("\n").map((line) => JSON.parse(line));
  const of = (type) => events.filter((e) => e.type === type);
  return { last: events.at(-1), text: of("text").map((e) => e.delta).join(""), calls: of("tool_call"), results: of("tool_result") };
}
const toolMode = (n) => geminiRequests[n].toolConfig.functionCallingConfig.mode;

test("a tool that fails once is retried, and the shopper sees one search", async () => {
  gemini = [search, say("Try the hoodie.")];
  tool = [crash, found];
  const { last, text, calls, results } = await ask();
  assert.equal(last.type, "done");
  assert.equal(text, "Try the hoodie.");
  assert.equal(toolCalls, 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(results.map((r) => [r.ok, r.count]), [[true, 1]]);
});

test("a tool that never answers is given up on, and Gemini answers without it", async () => {
  gemini = [search, say("I couldn't check the catalog.")];
  tool = [silent];
  const { last, text, results } = await ask();
  assert.equal(last.type, "done");
  assert.equal(text, "I couldn't check the catalog.");
  assert.equal(toolCalls, 2);
  assert.deepEqual(results.map((r) => r.error), ["The catalog took too long to answer"]);
  assert.equal(toolMode(1), "NONE");
  assert.match(geminiRequests[1].contents.at(-1).parts.at(-1).text, /^Reply to the shopper now/);
});

test("an error the tool itself reports isn't retried, and Gemini can use tools again", async () => {
  gemini = [search, say("That item doesn't exist.")];
  tool = [refuse];
  const { last, results } = await ask();
  assert.equal(last.type, "done");
  assert.equal(toolCalls, 1);
  assert.equal(results[0].error, "No product with id 999");
  assert.equal(toolMode(1), "AUTO");
});

for (const [name, failure] of [["is overloaded", status(503)], ["goes silent", silent], ["drops the connection", drop]]) {
  test(`Gemini is asked again when it ${name} before any text`, async () => {
    gemini = [failure, say("Hello.")];
    const { last, text } = await ask();
    assert.equal(last.type, "done");
    assert.equal(text, "Hello.");
    assert.equal(geminiRequests.length, 2);
  });
}

for (const [name, failure] of [["breaks off", breakAfter("Try the")], ["goes silent", silentAfter("Try the")]]) {
  test(`Gemini isn't asked again when it ${name} after some text`, async () => {
    gemini = [failure];
    const { last, text } = await ask();
    assert.equal(last.code, "answer_cut_off");
    assert.equal(text, "Try the");
    assert.equal(geminiRequests.length, 1);
  });
}

test("Gemini isn't asked again when the usage limit is reached", async () => {
  gemini = [status(429)];
  const { last } = await ask();
  assert.equal(last.code, "rate_limited");
  assert.equal(geminiRequests.length, 1);
});

for (const [code, failure] of [["provider_error", status(503)], ["provider_timeout", silent], ["provider_error", drop]]) {
  test(`products found before Gemini fails twice are kept (${failure.name || "503"})`, async () => {
    gemini = [search, failure];
    const { last, results } = await ask();
    assert.equal(last.code, code);
    assert.match(last.message, /products I found are still shown/);
    assert.equal(results[0].products[0].name, HOODIE.name);
    assert.equal(geminiRequests.length, 3);
  });
}

test("connecting to the catalog is tried twice", async () => {
  connect = [crash, ok];
  assert.equal((await ask()).last.type, "done");
  assert.equal(connects, 2);
});

test("a catalog that is down gives a clear message", async () => {
  connect = [silent];
  const { last } = await ask();
  assert.equal(last.code, "catalog_unreachable");
  assert.doesNotMatch(last.message, /still shown/);
  assert.equal(geminiRequests.length, 0);
});

test("the whole answer has a time limit", async () => {
  gemini = [thinkForever];
  const { last } = await ask();
  assert.equal(last.code, "timed_out");
  assert.equal(geminiRequests.length, 1);
});

test("stopping the reply stops the retries", async () => {
  gemini = [silent];
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  await assert.rejects(post(stop.signal).then((r) => r.text()), { name: "AbortError" });
  await sleep(2500);
  assert.equal(geminiRequests.length, 1);
});
