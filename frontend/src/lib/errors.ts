import { ApiError } from "@google/genai";

/** A model call that failed without an error from Google: it went silent, lost the connection, or broke off mid-answer. */
export class ModelError extends Error {
  constructor(
    readonly reason: "timeout" | "connection" | "cut_off",
    cause: unknown,
  ) {
    super(`model call failed (${reason}): ${String(cause)}`, { cause });
    this.name = "ModelError";
  }
}

/** The whole answer took longer than its time limit. */
export class TurnTimeoutError extends Error {
  constructor() {
    super("the answer took too long");
    this.name = "TurnTimeoutError";
  }
}

const TEMPORARY_STATUSES = [408, 500, 502, 503, 504];

/**
 * Is a second try of a model call worth it? Not after text has reached the shopper, who would
 * see it twice. Not for 429 either: Google asks for a wait longer than a shopper's patience.
 */
export function canRetryModel(err: unknown): boolean {
  if (err instanceof ModelError) return err.reason !== "cut_off";
  return err instanceof ApiError && TEMPORARY_STATUSES.includes(err.status);
}

/** The catalog tools only read, so a second try is safe. Errors about the request itself would only repeat. */
export function canRetryTool(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== "number") return true;
  const invalidRequest = code <= -32600 && code >= -32602; // JSON-RPC: bad request, unknown method, bad arguments
  const refused = code >= 400 && code < 500 && code !== 408 && code !== 429;
  return !invalidRequest && !refused;
}

/** Map provider and network failures to messages a visitor can act on. */
export function describeError(err: unknown): { code: string; message: string; status: number } {
  if (err instanceof TurnTimeoutError) {
    return { code: "timed_out", status: 504, message: "This took too long, so I stopped. Please try again." };
  }
  if (err instanceof ModelError) {
    if (err.reason === "timeout") {
      return { code: "provider_timeout", status: 504, message: "The AI service took too long to answer. Please try again." };
    }
    if (err.reason === "cut_off") {
      return { code: "answer_cut_off", status: 502, message: "The answer was cut off. Please try again." };
    }
    return { code: "provider_error", status: 502, message: "The AI service couldn't be reached. Please try again." };
  }

  const raw = err instanceof Error ? err.message : String(err);
  // The SDK nests Google's JSON error inside the message; the innermost "code" is the real HTTP status.
  const codes = [...raw.matchAll(/"code":\s*(\d{3})/g)].map((m) => Number(m[1]));
  const status = codes.at(-1) ?? (err instanceof ApiError ? err.status : undefined);

  if (status !== undefined) {
    // Google reports depleted prepaid credits as 402 + RESOURCE_EXHAUSTED, so check 402 first.
    if (status === 402) {
      return {
        code: "quota_exhausted",
        status: 503,
        message: "The AI service's usage credits are used up. The site owner needs to top up the Gemini project.",
      };
    }
    if (status === 429) {
      return {
        code: "rate_limited",
        status: 429,
        message: "The AI service is busy or its usage limit was reached. Wait a minute and try again.",
      };
    }
    if (status === 400 && /API key/i.test(raw)) {
      return { code: "bad_api_key", status: 500, message: "The server's Gemini API key is invalid." };
    }
    if (status === 401 || status === 403) {
      return { code: "bad_api_key", status: 500, message: "The server's Gemini API key was rejected." };
    }
    if (status === 404) {
      return {
        code: "model_not_found",
        status: 500,
        message: "The configured Gemini model is unavailable. Check GEMINI_MODEL.",
      };
    }
    if (status >= 500) {
      return { code: "provider_error", status: 502, message: "The AI service had a temporary problem. Try again." };
    }
  }

  if (/ECONNREFUSED|fetch failed|ENOTFOUND|Streamable HTTP|MCP error/i.test(raw)) {
    return { code: "catalog_unreachable", status: 502, message: "Couldn't reach the product catalog server." };
  }

  return { code: "internal_error", status: 500, message: "Something went wrong. Please try again." };
}
