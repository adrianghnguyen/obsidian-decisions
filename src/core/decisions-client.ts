import type {
  DecisionsApiQuestion,
  DecisionsApiRequest,
  DecisionsApiResponse,
  HttpTransport,
} from "./types";

export const DEFAULT_DECISIONS_MODEL = "gemini-decision-2";
export const DEFAULT_DECISIONS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/decisions";

export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 1000;
export const DEFAULT_MAX_DELAY_MS = 30_000;
export const DEFAULT_MAX_SERVER_RETRY_AFTER_MS = 60_000;

export type DecisionsErrorKind =
  | "auth"
  | "quota_exhausted"
  | "rate_limit"
  | "transient"
  | "invalid_request"
  | "network"
  | "unknown";

export interface DecisionsApiErrorMeta {
  kind?: DecisionsErrorKind;
  retryable?: boolean;
  retryAfterMs?: number;
}

export class DecisionsApiError extends Error {
  readonly status: number;
  readonly kind: DecisionsErrorKind;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly rawMessage: string;

  constructor(status: number, message: string, meta?: DecisionsApiErrorMeta) {
    super(`Gemini Decisions API error (${status}): ${message}`);
    this.name = "DecisionsApiError";
    this.status = status;
    this.rawMessage = message;
    this.kind = meta?.kind ?? inferErrorKind(status);
    this.retryable = meta?.retryable ?? false;
    this.retryAfterMs = meta?.retryAfterMs;
  }
}

export class DecisionsAbortError extends Error {
  constructor(message = "Gemini Decisions API request aborted.") {
    super(message);
    this.name = "DecisionsAbortError";
  }
}

export interface DecisionsRetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  reason: DecisionsErrorKind;
  message: string;
  status: number;
}

export interface DecisionsRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxServerRetryAfterMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface DecisionsEvaluateOptions {
  signal?: AbortSignal;
  onRetry?: (info: DecisionsRetryInfo) => void;
}

export interface DecisionsClientOptions {
  apiKey: string;
  model?: string;
  endpoint?: string;
  transport: HttpTransport;
  retry?: DecisionsRetryOptions;
}

export function isFatalDecisionsError(err: unknown): err is DecisionsApiError {
  return (
    err instanceof DecisionsApiError &&
    (err.kind === "auth" || err.kind === "quota_exhausted")
  );
}

export function isTransientDecisionsError(err: unknown): err is DecisionsApiError {
  return (
    err instanceof DecisionsApiError &&
    (err.kind === "rate_limit" || err.kind === "transient" || err.kind === "network")
  );
}

function inferErrorKind(status: number): DecisionsErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) {
    return "transient";
  }
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return "invalid_request";
  }
  if (status === 0) return "network";
  return "unknown";
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

export function parseRetryAfterMs(
  headerValue: string | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return undefined;
}

function parseGoogleDurationMs(duration: string | undefined): number | undefined {
  if (typeof duration !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)s$/i.exec(duration.trim());
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.ceil(seconds * 1000);
}

interface ParsedGoogleErrorDetails {
  message: string;
  retryDelayMs?: number;
  quotaTexts: string[];
}

export function parseGoogleErrorDetails(
  bodyText: string,
  status: number
): ParsedGoogleErrorDetails {
  const quotaTexts: string[] = [];
  let retryDelayMs: number | undefined;
  let message = "";

  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        message?: unknown;
        details?: unknown;
      };
    };

    if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) {
      message = parsed.error.message.trim();
    }

    const details = parsed?.error?.details;
    if (Array.isArray(details)) {
      for (const detail of details) {
        if (!detail || typeof detail !== "object") continue;
        const record = detail as Record<string, unknown>;
        const type = typeof record["@type"] === "string" ? record["@type"] : "";

        if (type.endsWith("google.rpc.RetryInfo")) {
          const parsedDelay = parseGoogleDurationMs(
            typeof record.retryDelay === "string" ? record.retryDelay : undefined
          );
          if (parsedDelay !== undefined) {
            retryDelayMs = parsedDelay;
          }
        }

        if (type.endsWith("google.rpc.QuotaFailure") && Array.isArray(record.violations)) {
          for (const violation of record.violations) {
            if (!violation || typeof violation !== "object") continue;
            const v = violation as Record<string, unknown>;
            for (const key of ["quotaId", "description", "subject", "quotaMetric"]) {
              if (typeof v[key] === "string" && (v[key] as string).trim()) {
                quotaTexts.push((v[key] as string).trim());
              }
            }
          }
        }
      }
    }
  } catch {
    // Non-JSON body; fall through
  }

  if (!message) {
    const trimmed = bodyText.trim();
    message = trimmed ? trimmed.slice(0, 300) : `HTTP ${status}`;
  }

  return { message, retryDelayMs, quotaTexts };
}

const QUOTA_EXHAUSTED_PATTERN =
  /perday|per_day|requestsperday|\brpd\b|daily|spend|billing|limit:\s*0\b/i;

export function classifyHttpError(
  status: number,
  bodyText: string,
  headers?: Record<string, string>,
  nowMs = Date.now()
): DecisionsApiError {
  const details = parseGoogleErrorDetails(bodyText, status);
  const headerRetryAfterMs = parseRetryAfterMs(
    getHeaderCaseInsensitive(headers, "retry-after"),
    nowMs
  );
  const retryAfterMs = headerRetryAfterMs ?? details.retryDelayMs;

  if (status === 401 || status === 403) {
    return new DecisionsApiError(status, details.message, {
      kind: "auth",
      retryable: false,
    });
  }

  if (status === 429) {
    const combinedText = [details.message, ...details.quotaTexts].join(" ");
    const isQuotaExhausted = QUOTA_EXHAUSTED_PATTERN.test(combinedText);
    if (isQuotaExhausted) {
      return new DecisionsApiError(status, details.message, {
        kind: "quota_exhausted",
        retryable: false,
        retryAfterMs,
      });
    }
    return new DecisionsApiError(status, details.message, {
      kind: "rate_limit",
      retryable: true,
      retryAfterMs,
    });
  }

  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) {
    return new DecisionsApiError(status, details.message, {
      kind: "transient",
      retryable: true,
      retryAfterMs,
    });
  }

  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return new DecisionsApiError(status, details.message, {
      kind: "invalid_request",
      retryable: false,
    });
  }

  return new DecisionsApiError(status, details.message, {
    kind: "unknown",
    retryable: false,
  });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DecisionsAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DecisionsAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class DecisionsClient {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly transport: HttpTransport;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxServerRetryAfterMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(options: DecisionsClientOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_DECISIONS_MODEL;
    this.endpoint = options.endpoint ?? DEFAULT_DECISIONS_ENDPOINT;
    this.transport = options.transport;
    this.maxRetries = Math.max(0, options.retry?.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseDelayMs = Math.max(0, options.retry?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = Math.max(0, options.retry?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
    this.maxServerRetryAfterMs = Math.max(
      0,
      options.retry?.maxServerRetryAfterMs ?? DEFAULT_MAX_SERVER_RETRY_AFTER_MS
    );
    this.sleep = options.retry?.sleep ?? defaultSleep;
    this.random = options.retry?.random ?? Math.random;
  }

  async evaluate(
    input: string,
    questions: Record<string, DecisionsApiQuestion>,
    modelOverride?: string,
    options?: DecisionsEvaluateOptions
  ): Promise<DecisionsApiResponse> {
    if (!this.apiKey.trim()) {
      throw new DecisionsApiError(401, "Missing Gemini API key.", {
        kind: "auth",
        retryable: false,
      });
    }

    const payload: DecisionsApiRequest = {
      model: modelOverride ?? this.model,
      input,
      questions,
    };
    const body = JSON.stringify(payload);
    const maxAttempts = this.maxRetries + 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (options?.signal?.aborted) {
        throw new DecisionsAbortError();
      }

      let response: Awaited<ReturnType<HttpTransport>>;
      let attemptError: DecisionsApiError | null = null;

      try {
        response = await this.transport({
          url: this.endpoint,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.apiKey,
          },
          body,
        });
      } catch (err) {
        if (options?.signal?.aborted) {
          throw new DecisionsAbortError();
        }
        const message = err instanceof Error ? err.message : String(err);
        attemptError = new DecisionsApiError(0, message || "Network request failed.", {
          kind: "network",
          retryable: true,
        });
        response = { status: 0, text: "" };
      }

      if (!attemptError && response.status >= 200 && response.status < 300) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.text);
        } catch {
          throw new DecisionsApiError(response.status, "Invalid JSON response from API.", {
            kind: "invalid_request",
            retryable: false,
          });
        }

        if (
          typeof parsed !== "object" ||
          parsed === null ||
          typeof (parsed as { answers?: unknown }).answers !== "object" ||
          (parsed as { answers?: unknown }).answers === null
        ) {
          throw new DecisionsApiError(
            response.status,
            "API response is missing the `answers` map.",
            { kind: "invalid_request", retryable: false }
          );
        }

        return parsed as DecisionsApiResponse;
      }

      const apiError =
        attemptError ?? classifyHttpError(response.status, response.text, response.headers);

      if (!apiError.retryable || attempt >= this.maxRetries) {
        throw apiError;
      }

      if (
        apiError.retryAfterMs !== undefined &&
        apiError.retryAfterMs > this.maxServerRetryAfterMs
      ) {
        const waitSeconds = Math.ceil(apiError.retryAfterMs / 1000);
        throw new DecisionsApiError(
          apiError.status,
          `${apiError.rawMessage} (server requested retry after ${waitSeconds}s)`,
          {
            kind: apiError.kind,
            retryable: false,
            retryAfterMs: apiError.retryAfterMs,
          }
        );
      }

      const baseBackoff = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
      const jitterRatio = Math.max(0, Math.min(1, this.random())) * 0.25;
      const backoffWithJitter = Math.round(baseBackoff * (1 + jitterRatio));
      const delayMs = Math.min(
        this.maxServerRetryAfterMs,
        Math.max(backoffWithJitter, apiError.retryAfterMs ?? 0)
      );

      options?.onRetry?.({
        attempt: attempt + 1,
        maxAttempts,
        delayMs,
        reason: apiError.kind,
        message: apiError.rawMessage,
        status: apiError.status,
      });

      await this.sleep(delayMs, options?.signal);
    }

    throw new DecisionsApiError(0, "Exhausted retry attempts.", {
      kind: "unknown",
      retryable: false,
    });
  }
}
