import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { CHECKS, grade, matches } from "./grade.mjs";

const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const catalog = await read("../backend/data/products.json");
const cases = await read("./cases.json");

const passes = (c, answer) => assert.deepEqual(grade(c, answer, catalog), []);
const fails = (c, answer, reason) => assert.match(grade(c, answer, catalog).join("; "), reason);

test("all, any and only look at the products named in the answer", () => {
  const c = { ask: "Red items", all: [2, 6], only: true };
  passes(c, "The **Crimson Running Cap** and the sunset graphic tee.");
  fails(c, "The Crimson Running Cap.", /should name 2, 6; named 6/);
  fails(c, "Crimson Running Cap, Sunset Graphic Tee, Charcoal Beanie.", /should name only/);
  passes({ ask: "Gift", any: [6, 11] }, "Try the Lime Sport Socks.");
  fails({ ask: "Gift", any: [6, 11] }, "Try the Charcoal Beanie.", /one of 6, 11; named 9/);
});

test("within accepts any matching product and rejects the rest", () => {
  const c = { ask: "Under $20", within: { max_price: 20 } };
  passes(c, "The Charcoal Beanie is $12.");
  fails(c, "The Charcoal Beanie or the Classic Black Hoodie.", /outside the request: 1/);
  fails(c, "We have a few things.", /named none/);
});

test("some needs one matching product and allows others", () => {
  const c = { ask: "For a runner", some: { tags: ["running"] } };
  passes(c, "The Crimson Running Cap, maybe with the Charcoal Beanie.");
  fails(c, "The Charcoal Beanie.", /named 9/);
});

test("matches combines filters with AND and ignores case", () => {
  const hoodie = catalog.find((p) => p.id === 1);
  assert.ok(matches(hoodie, { colors: ["Black", "red"], city: "portland", max_price: 39.9 }));
  assert.ok(!matches(hoodie, { colors: ["black"], tags: ["belt"] }));
  assert.ok(!matches(hoodie, { min_price: 40 }));
});

test("says and never read curly apostrophes as straight ones", () => {
  passes({ ask: "Laptops?", says: "\\bdon't\\b" }, "We don’t sell those.");
  fails({ ask: "Laptops?", says: "\\bdon't\\b" }, "Sure!", /doesn't match/);
  fails({ ask: "Laptops?", never: "in stock" }, "Yes, in stock.", /forbidden/);
});

test("prices catches amounts that aren't in the catalog or the question", () => {
  const c = { ask: "Hoodie under $45?", prices: true };
  passes(c, "The hoodie is $39.90, under your $45 limit.");
  fails(c, "The hoodie is $19.99.", /\$19\.99/);
});

test("an empty answer always fails", () => {
  fails({ ask: "Hi", never: "x" }, " \n", /empty/);
});

test("no product name contains another, so named products are unambiguous", () => {
  const names = catalog.map((p) => p.name.toLowerCase());
  for (const a of names) assert.equal(names.filter((b) => b.includes(a)).length, 1, a);
});

test("every question is well formed and can be answered from the catalog", () => {
  const ids = new Set(catalog.map((p) => p.id));
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length, "ids must be unique");
  for (const c of cases) {
    const unknown = Object.keys(c).filter((k) => !["id", "ask", "history", ...CHECKS].includes(k));
    assert.deepEqual(unknown, [], `${c.id}: unknown fields`);
    assert.ok(c.ask && CHECKS.some((k) => c[k]), `${c.id}: needs a question and a check`);
    assert.ok(!c.only || c.all, `${c.id}: "only" needs "all"`);
    for (const id of [...(c.all ?? []), ...(c.any ?? [])]) assert.ok(ids.has(id), `${c.id}: no product ${id}`);
    for (const filters of [c.within, c.some]) {
      if (filters) assert.ok(catalog.some((p) => matches(p, filters)), `${c.id}: nothing in the catalog matches`);
    }
    for (const pattern of [c.says, c.never]) if (pattern) new RegExp(pattern, "i");
  }
});
