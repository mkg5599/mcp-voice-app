/**
 * Grading rules for the answer tests. They look only at what the shopper would read,
 * never at which tools the agent used, because several paths can be correct.
 *
 * A case can combine these checks (see README.md):
 *   all     every one of these product ids is named
 *   any     at least one of these product ids is named
 *   only    with `all`: no other product is named
 *   within  at least one product is named, and every named product matches these filters
 *   some    at least one named product matches these filters
 *   says    the answer matches this regular expression (case-insensitive)
 *   never   the answer doesn't match this regular expression
 *   prices  every $ amount is a real catalog price or one the shopper mentioned
 */
export const CHECKS = ["all", "any", "only", "within", "some", "says", "never", "prices"];

/** Same meaning as the backend's filters: ANY color, ANY tag, inclusive prices. */
export function matches(product, filters) {
  const lower = (list) => (list ?? []).map((x) => x.toLowerCase());
  const overlaps = (want, have) => lower(want).some((x) => lower(have).includes(x));
  if (filters.colors && !overlaps(filters.colors, product.colors)) return false;
  if (filters.tags && !overlaps(filters.tags, product.tags)) return false;
  if (filters.city && filters.city.toLowerCase() !== product.city.toLowerCase()) return false;
  if (filters.min_price !== undefined && product.price < filters.min_price) return false;
  if (filters.max_price !== undefined && product.price > filters.max_price) return false;
  return true;
}

export function namedProducts(answer, catalog) {
  const text = answer.toLowerCase();
  return catalog.filter((p) => text.includes(p.name.toLowerCase()));
}

function dollarAmounts(text) {
  return [...text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)].map((m) => Number(m[1].replaceAll(",", "")));
}

/** Returns the list of problems; an empty list is a pass. */
export function grade(c, rawAnswer, catalog) {
  // Models mix curly and straight apostrophes; the patterns use straight ones.
  const answer = rawAnswer.replaceAll("’", "'");
  if (!answer.trim()) return ["the answer was empty"];

  const problems = [];
  const named = namedProducts(answer, catalog);
  const ids = named.map((p) => p.id);
  const shown = ids.length ? ids.join(", ") : "none";

  if (c.all && !c.all.every((id) => ids.includes(id))) {
    problems.push(`should name ${c.all.join(", ")}; named ${shown}`);
  }
  if (c.any && !c.any.some((id) => ids.includes(id))) {
    problems.push(`should name one of ${c.any.join(", ")}; named ${shown}`);
  }
  if (c.only && ids.some((id) => !c.all.includes(id))) {
    problems.push(`should name only ${c.all.join(", ")}; named ${shown}`);
  }
  if (c.within) {
    const wrong = named.filter((p) => !matches(p, c.within)).map((p) => p.id);
    if (!named.length) problems.push("should name at least one product; named none");
    if (wrong.length) problems.push(`named products outside the request: ${wrong.join(", ")}`);
  }
  if (c.some && !named.some((p) => matches(p, c.some))) {
    problems.push(`should name a product matching ${JSON.stringify(c.some)}; named ${shown}`);
  }
  if (c.says && !new RegExp(c.says, "i").test(answer)) problems.push(`answer doesn't match /${c.says}/`);
  if (c.never && new RegExp(c.never, "i").test(answer)) problems.push(`answer matches forbidden /${c.never}/`);
  if (c.prices) {
    const asked = [...(c.history ?? []).map((m) => m.content), c.ask].join("\n");
    const known = new Set([...catalog.map((p) => p.price), ...dollarAmounts(asked)]);
    const invented = dollarAmounts(answer).filter((amount) => !known.has(amount));
    if (invented.length) problems.push(`prices not in the catalog: ${invented.map((a) => `$${a}`).join(", ")}`);
  }
  return problems;
}
