import { describe, expect, it, vi } from "vitest";
import {
  DecisionsApiError,
  DecisionsClient,
  DEFAULT_DECISIONS_ENDPOINT,
} from "../decisions-client";
import type { HttpRequest, HttpResponse } from "../types";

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
    const client = new DecisionsClient({
      apiKey,
      transport: async () => ({
        status: 403,
        text: JSON.stringify({ error: { message: "API key not valid" } }),
      }),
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
      expect((err as Error).message).toContain("403");
      expect((err as Error).message).toContain("API key not valid");
      expect((err as Error).message).not.toContain(apiKey);
    }
  });
});
