import type {
  DecisionsApiQuestion,
  DecisionsApiRequest,
  DecisionsApiResponse,
  HttpTransport,
} from "./types";

export const DEFAULT_DECISIONS_MODEL = "gemini-decision-2";
export const DEFAULT_DECISIONS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/decisions";

export class DecisionsApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`Gemini Decisions API error (${status}): ${message}`);
    this.name = "DecisionsApiError";
    this.status = status;
  }
}

export interface DecisionsClientOptions {
  apiKey: string;
  model?: string;
  endpoint?: string;
  transport: HttpTransport;
}

function extractErrorMessage(bodyText: string, status: number): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string } };
    if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) {
      return parsed.error.message.trim();
    }
  } catch {
    // Non-JSON body; fall through
  }
  const trimmed = bodyText.trim();
  return trimmed ? trimmed.slice(0, 300) : `HTTP ${status}`;
}

export class DecisionsClient {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly transport: HttpTransport;

  constructor(options: DecisionsClientOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_DECISIONS_MODEL;
    this.endpoint = options.endpoint ?? DEFAULT_DECISIONS_ENDPOINT;
    this.transport = options.transport;
  }

  async evaluate(
    input: string,
    questions: Record<string, DecisionsApiQuestion>,
    modelOverride?: string
  ): Promise<DecisionsApiResponse> {
    if (!this.apiKey.trim()) {
      throw new DecisionsApiError(401, "Missing Gemini API key.");
    }

    const payload: DecisionsApiRequest = {
      model: modelOverride ?? this.model,
      input,
      questions,
    };

    const response = await this.transport({
      url: this.endpoint,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify(payload),
    });

    if (response.status < 200 || response.status >= 300) {
      throw new DecisionsApiError(
        response.status,
        extractErrorMessage(response.text, response.status)
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new DecisionsApiError(response.status, "Invalid JSON response from API.");
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { answers?: unknown }).answers !== "object" ||
      (parsed as { answers?: unknown }).answers === null
    ) {
      throw new DecisionsApiError(
        response.status,
        "API response is missing the `answers` map."
      );
    }

    return parsed as DecisionsApiResponse;
  }
}
