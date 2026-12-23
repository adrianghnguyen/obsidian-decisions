import { requestUrl } from "obsidian";
import type { HttpRequest, HttpResponse, HttpTransport } from "../core/types";

export function createObsidianTransport(): HttpTransport {
  return async (request: HttpRequest): Promise<HttpResponse> => {
    const response = await requestUrl({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.body,
      throw: false,
    });
    return {
      status: response.status,
      text: response.text,
      headers: response.headers,
    };
  };
}
