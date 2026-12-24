# Answer tests

45 shopping questions that measure how often the agent answers correctly. An AI answer changes from run
to run, so each question is asked several times and the result is a pass rate, not a single pass or fail.

The tests go through `/api/chat`, the same address the browser uses, and grade only the text a shopper
would read. They keep working when the agent behind that address is rewritten.

## Run them

1. In `frontend/.env.local`, add these two lines so the app's own limits don't stop the run. This affects
   your computer only.

   ```
   RATE_LIMIT_CHAT=0/1
   RATE_LIMIT_CHAT_GLOBAL=0/1
   ```

2. Start the backend and the frontend ([SETUP.md](../SETUP.md)).
3. From the repository root:

   ```bash
   node evals/run.mjs                      # all 45 questions, 3 times each
   node evals/run.mjs portland false-      # only questions whose id contains one of these
   ```

A full run sends 135 messages, and each message is usually two or more Gemini calls. Try a few questions
first if your key has a low quota.

| Variable | Default | Purpose |
|----------|---------|---------|
| `TRIALS` | `3` | Times each question is asked |
| `PAUSE_MS` | `0` | Wait between messages, to stay under Gemini's per-minute limit |
| `APP_URL` | `http://localhost:3000` | The app to test |

## Read the result

Each line shows passes out of graded answers, and the first problem found:

```
3/3  portland
2/3  false-price  <- answer doesn't match /39\.9/
```

Every answer, with the tools used and the time taken, is saved in `evals/latest.json` (not committed). Read
each failure and decide whether the agent was wrong or the test was too strict.

Answers that "couldn't run" are left out of the pass rate. `rate_limited` there is Gemini's limit;
`quota_exhausted` means the key is out of credits. An empty answer counts as a failure.

## Results so far

| Date | Change | Model | Passed | Median / slowest answer |
|------|--------|-------|--------|-------------------------|
| 2026-12-24 | Starting point: 200 products, original agent loop | `gemini-flash-latest` | 134 of 135 (99.3%) | 4.4 s / 17.5 s |
| 2026-12-24 | Agent moved to LangGraph | `gemini-flash-latest` | 135 of 135 (100%) | 4.3 s / 20.0 s |
| 2026-12-24 | Time limits and retries | `gemini-flash-latest` | 135 of 135 (100%) | 4.4 s / 15.2 s |

The starting run scored 132 of 135 (97.8%). Two of the three failures were `hoodies-under-40` being too strict: it
rejected correct answers that also suggested sweatshirts under $40. The table shows the same answers graded with the
corrected question. The remaining failure is real: "Do you have anything purple?" once got an empty reply after the
agent used all 5 steps.

## Add a question

Add an object to `cases.json` with an `id`, the question in `ask`, optionally earlier messages in `history`,
and one or more checks:

| Check | Passes when |
|-------|-------------|
| `all` | Every listed product id is named |
| `any` | At least one listed product id is named |
| `only` | With `all`: no other product is named |
| `within` | At least one product is named and every named product matches the filters (`colors`, `tags`, `city`, `min_price`, `max_price`) |
| `some` | At least one named product matches the filters |
| `says` | The answer matches this regular expression |
| `never` | The answer doesn't match this regular expression |
| `prices` | Every dollar amount is a catalog price or one the shopper mentioned |

A product counts as named when its full name appears in the answer. `all` and `any` depend on the current
catalog, so review them when products change.

`node --test evals/grade.test.mjs` checks the grader and the question list without calling Gemini. CI runs it.
