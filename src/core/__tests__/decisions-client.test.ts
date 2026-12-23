import { describe, expect, it, vi } from "vitest";
import {
  classifyHttpError,
  DecisionsAbortError,
  DecisionsApiError,
  DecisionsClient,
  DEFAULT_DECISIONS_ENDPOINT,
  isFatalDecisionsError,
  isTransientDecisionsError,
  parseRetryAfterMs,
  type DecisionsRetryInfo,
} from "../decisions-client";
import type { HttpRequest, HttpResponse } from "../types";

const okResponse: HttpResponse = {
  status: 200,
  text: JSON.stringify({
    answers: {
      flag: { type: "noul", noul: 0.92, confidence: 0.92 },
    },
    usageMetadata: { promptTokenCount: 15, totalTokenCount: 15 },
  }),
};

describe("DecisionsClient", () => {
  it("posts structured request with x-goog-api-key header and returns answers", async () => {
    let captured: HttpRequest | undefined;
    const transport = vi.fn(async (req: HttpRequest): Promise<HttpResponse> => {
      captured = req;
      return {
        status: 200,
        text: JSON.stringify({
          answers: {
            is_urgent: { type: "noul", noul: 0.92, confidence: 0.92 },
          },
          usageMetadata: { promptTokenCount: 15, totalTokenCount: 15 },
        }),
      };
    });

    const client = new DecisionsClient({
      apiKey: "secret-test-key",
      transport,
    });

    const res = await client.evaluate("Fix prod ASAP", {
      is_urgent: { type: "noul", instructions: "Is this urgent?" },
    });

    expect(captured?.url).toBe(DEFAULT_DECISIONS_ENDPOINT);
    expect(captured?.method).toBe("POST");
    expect(captured?.headers["x-goog-api-key"]).toBe("secret-test-key");
    expect(captured?.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(captured?.body ?? "{}")).toEqual({
      model: "gemini-decision-2",
      input: "Fix prod ASAP",
      questions: {
        is_urgent: { type: "noul", instructions: "Is this urgent?" },
      },
    });
    expect(res.answers.is_urgent).toEqual({
      type: "noul",
      noul: 0.92,
      confidence: 0.92,
    });
  });

  it("throws DecisionsApiError on non-2xx without leaking API key", async () => {
    const apiKey = "super-secret-key-123";
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status: 403,
      text: JSON.stringify({ error: { message: "API key not valid" } }),
    }));
    const client = new DecisionsClient({
      apiKey,
      transport,
    });

    await expect(
      client.evaluate("note", {
        flag: { type: "noul", instructions: "check" },
      })
    ).rejects.toThrowError(DecisionsApiError);

    try {
      await client.evaluate("note", {
        flag: { type: "noul", instructions: "check" },
      });
    } catch (err) {
      const apiErr = err as DecisionsApiError;
      expect(apiErr.kind).toBe("auth");
      expect(apiErr.retryable).toBe(false);
      expect(isFatalDecisionsError(apiErr)).toBe(true);
      expect(apiErr.message).toContain("403");
      expect(apiErr.message).toContain("API key not valid");
      expect(apiErr.message).not.toContain(apiKey);
    }
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("parses Retry-After numeric seconds and HTTP-date values", () => {
    const now = Date.parse("2026-12-22T20:00:00.000Z");
    expect(parseRetryAfterMs("4", now)).toBe(4000);
    expect(parseRetryAfterMs("1.5", now)).toBe(1500);
    expect(parseRetryAfterMs("Tue, 22 Dec 2026 20:00:07 GMT", now)).toBe(7000);
    expect(parseRetryAfterMs("Tue, 22 Dec 2026 19:59:55 GMT", now)).toBe(0);
    expect(parseRetryAfterMs("invalid", now)).toBeUndefined();
  });

  it("retries transient 429 honoring lowercase retry-after header and fires onRetry", async () => {
    const sleep = vi.fn(async () => {});
    const onRetry = vi.fn<(info: DecisionsRetryInfo) => void>();
    const transport = vi
      .fn<() => Promise<HttpResponse>>()
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({ error: { message: "Rate limit exceeded (RPM)." } }),
        headers: { "retry-after": "3" },
      })
      .mockResolvedValueOnce(okResponse);

    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 3, baseDelayMs: 500, sleep, random: () => 0 },
    });

    const res = await client.evaluate(
      "note",
      { flag: { type: "noul", instructions: "check" } },
      undefined,
      { onRetry }
    );

    expect(res.answers.flag).toEqual({ type: "noul", noul: 0.92, confidence: 0.92 });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(3000, undefined);
    expect(onRetry).toHaveBeenCalledWith({
      attempt: 1,
      maxAttempts: 4,
      delayMs: 3000,
      reason: "rate_limit",
      message: "Rate limit exceeded (RPM).",
      status: 429,
    });
  });

  it("honors Retry-After HTTP-date header on 429", async () => {
    const futureDate = new Date(Date.now() + 5000).toUTCString();
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => {});
    const transport = vi
      .fn<() => Promise<HttpResponse>>()
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({ error: { message: "Too many requests" } }),
        headers: { "Retry-After": futureDate },
      })
      .mockResolvedValueOnce(okResponse);

    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 2, baseDelayMs: 100, sleep, random: () => 0 },
    });

    await client.evaluate("note", { flag: { type: "noul", instructions: "check" } });

    expect(transport).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    const delay = sleep.mock.calls[0][0];
    expect(delay).toBeGreaterThanOrEqual(3000);
    expect(delay).toBeLessThanOrEqual(6000);
  });

  it("honors Google RetryInfo.retryDelay in error body", async () => {
    const sleep = vi.fn(async () => {});
    const transport = vi
      .fn<() => Promise<HttpResponse>>()
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({
          error: {
            message: "Quota exceeded for TPM",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.RetryInfo",
                retryDelay: "2.5s",
              },
            ],
          },
        }),
      })
      .mockResolvedValueOnce(okResponse);

    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 2, baseDelayMs: 100, sleep, random: () => 0 },
    });

    await client.evaluate("note", { flag: { type: "noul", instructions: "check" } });

    expect(sleep).toHaveBeenCalledWith(2500, undefined);
  });

  it("fails fast without sleeping when server retry delay exceeds 60s cap", async () => {
    const sleep = vi.fn(async () => {});
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status: 429,
      text: JSON.stringify({ error: { message: "Overloaded" } }),
      headers: { "Retry-After": "120" },
    }));

    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: {
        maxRetries: 3,
        baseDelayMs: 100,
        maxServerRetryAfterMs: 60_000,
        sleep,
        random: () => 0,
      },
    });

    await expect(
      client.evaluate("note", { flag: { type: "noul", instructions: "check" } })
    ).rejects.toMatchObject({
      name: "DecisionsApiError",
      status: 429,
      kind: "rate_limit",
      retryable: false,
      retryAfterMs: 120_000,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "PerDay quotaId",
      body: {
        error: {
          message: "Resource exhausted",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.QuotaFailure",
              violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }],
            },
          ],
        },
      },
    },
    {
      label: "RPD message",
      body: { error: { message: "Exceeded RPD quota for project." } },
    },
    {
      label: "spend cap message",
      body: { error: { message: "Rolling 10-minute spend limit exceeded." } },
    },
    {
      label: "limit: 0 message",
      body: { error: { message: "Quota exceeded, limit: 0, model: gemini-decision-2" } },
    },
  ])("classifies 429 $label as fatal quota_exhausted with no retry", async ({ body }) => {
    const sleep = vi.fn(async () => {});
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status: 429,
      text: JSON.stringify(body),
    }));

    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 3, baseDelayMs: 100, sleep },
    });

    try {
      await client.evaluate("note", { flag: { type: "noul", instructions: "check" } });
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DecisionsApiError);
      const apiErr = err as DecisionsApiError;
      expect(apiErr.kind).toBe("quota_exhausted");
      expect(apiErr.retryable).toBe(false);
      expect(isFatalDecisionsError(apiErr)).toBe(true);
    }

    expect(transport).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps PerMinute / RPM / TPM 429 QuotaFailure retryable", async () => {
    const sleep = vi.fn(async () => {});
    const transport = vi
      .fn<() => Promise<HttpResponse>>()
      .mockResolvedValueOnce({
        status: 429,
        text: JSON.stringify({
          error: {
            message: "Quota exceeded",
            details: [
              {
                "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                violations: [{ quotaId: "RequestsPerMinutePerProjectPerModel" }],
              },
            ],
          },
        }),
      })
      .mockResolvedValueOnce(okResponse);

    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 2, baseDelayMs: 100, sleep, random: () => 0 },
    });

    const res = await client.evaluate("note", { flag: { type: "noul", instructions: "check" } });
    expect(res.answers.flag).toBeDefined();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])("does not retry %i auth errors", async (status) => {
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status,
      text: JSON.stringify({ error: { message: "Unauthorized" } }),
    }));
    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
    });

    await expect(
      client.evaluate("note", { flag: { type: "noul", instructions: "check" } })
    ).rejects.toMatchObject({ kind: "auth", retryable: false, status });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([400, 413])("does not retry %i invalid_request errors", async (status) => {
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status,
      text: JSON.stringify({ error: { message: "Bad request" } }),
    }));
    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
    });

    await expect(
      client.evaluate("note", { flag: { type: "noul", instructions: "check" } })
    ).rejects.toMatchObject({ kind: "invalid_request", retryable: false, status });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("classifies invalid JSON responses as non-retryable invalid_request", async () => {
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status: 200,
      text: "not-json{",
    }));
    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
    });

    await expect(
      client.evaluate("note", { flag: { type: "noul", instructions: "check" } })
    ).rejects.toMatchObject({ kind: "invalid_request", retryable: false });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([500, 502, 503, 504])(
    "retries transient HTTP %i errors with exponential backoff then throws",
    async (status) => {
      const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => {});
      const transport = vi.fn(async (): Promise<HttpResponse> => ({
        status,
        text: JSON.stringify({ error: { message: "Service unavailable" } }),
      }));
      const client = new DecisionsClient({
        apiKey: "key",
        transport,
        retry: { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 10_000, sleep, random: () => 0 },
      });

      try {
        await client.evaluate("note", { flag: { type: "noul", instructions: "check" } });
        expect.unreachable("Should have thrown");
      } catch (err) {
        const apiErr = err as DecisionsApiError;
        expect(apiErr.kind).toBe("transient");
        expect(apiErr.status).toBe(status);
        expect(isTransientDecisionsError(apiErr)).toBe(true);
      }

      expect(transport).toHaveBeenCalledTimes(4);
      expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000]);
    }
  );

  it("retries thrown transport network errors and wraps as network DecisionsApiError", async () => {
    const sleep = vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => {});
    const transport = vi.fn(async (): Promise<HttpResponse> => {
      throw new Error("net::ERR_INTERNET_DISCONNECTED");
    });
    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 2, baseDelayMs: 250, sleep, random: () => 0 },
    });

    await expect(
      client.evaluate("note", { flag: { type: "noul", instructions: "check" } })
    ).rejects.toMatchObject({
      name: "DecisionsApiError",
      status: 0,
      kind: "network",
      retryable: true,
    });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([250, 500]);
  });

  it("aborts immediately when signal is pre-aborted or aborted during backoff sleep", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const transport = vi.fn(async (): Promise<HttpResponse> => ({
      status: 503,
      text: "unavailable",
    }));
    const client = new DecisionsClient({
      apiKey: "key",
      transport,
      retry: { maxRetries: 3, baseDelayMs: 5000, random: () => 0 },
    });

    await expect(
      client.evaluate(
        "note",
        { flag: { type: "noul", instructions: "check" } },
        undefined,
        { signal: preAborted.signal }
      )
    ).rejects.toThrowError(DecisionsAbortError);
    expect(transport).not.toHaveBeenCalled();

    const midSleep = new AbortController();
    const start = Date.now();
    const promise = client.evaluate(
      "note",
      { flag: { type: "noul", instructions: "check" } },
      undefined,
      {
        signal: midSleep.signal,
        onRetry: () => {
          setTimeout(() => midSleep.abort(), 10);
        },
      }
    );

    await expect(promise).rejects.toThrowError(DecisionsAbortError);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("classifyHttpError keeps unknown 4xx/5xx non-retryable", () => {
    const err = classifyHttpError(418, "teapot");
    expect(err.kind).toBe("unknown");
    expect(err.retryable).toBe(false);
  });
});
