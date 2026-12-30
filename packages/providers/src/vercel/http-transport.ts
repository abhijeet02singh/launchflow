import https from "node:https";
import http from "node:http";

export interface HttpRequestOptions {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface HttpResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

/**
 * Pluggable HTTP Transport abstraction for Vercel REST client.
 */
export interface HttpTransport {
  request(options: HttpRequestOptions): Promise<HttpResponse>;
}

/**
 * Standard HTTPS transport implementation using Node.js built-in https module.
 */
export class NodeHttpsTransport implements HttpTransport {
  public async request(options: HttpRequestOptions): Promise<HttpResponse> {
    const parsedUrl = new URL(options.url);
    const client = parsedUrl.protocol === "https:" ? https : http;

    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        return reject(new Error("REQUEST_ABORTED"));
      }

      const req = client.request(
        parsedUrl,
        {
          method: options.method,
          headers: options.headers,
          timeout: options.timeoutMs ?? 30_000
        },
        (res) => {
          let responseBody = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            responseBody += chunk;
          });
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 500,
              headers: res.headers,
              body: responseBody
            });
          });
        }
      );

      const onAbort = () => {
        req.destroy(new Error("REQUEST_ABORTED"));
      };

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("timeout", () => {
        req.destroy(new Error(`REQUEST_TIMEOUT: Request to ${parsedUrl.pathname} timed out after ${options.timeoutMs}ms.`));
      });

      req.on("error", (err) => {
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
        reject(err);
      });

      if (options.body) {
        req.write(options.body);
      }
      req.end();
    });
  }
}

export type MockHandler = (
  req: HttpRequestOptions
) => Promise<HttpResponse> | HttpResponse;

interface MockRoute {
  readonly method: string;
  readonly pattern: string | RegExp;
  readonly handler: MockHandler;
}

/**
 * Mock HTTP Transport for deterministic, isolated unit testing.
 */
export class MockHttpTransport implements HttpTransport {
  private readonly routes: MockRoute[] = [];
  private readonly recordedRequests: HttpRequestOptions[] = [];

  public on(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    pattern: string | RegExp,
    handler: MockHandler
  ): this {
    this.routes.push({ method, pattern, handler });
    return this;
  }

  public onGet(pattern: string | RegExp, handler: MockHandler): this {
    return this.on("GET", pattern, handler);
  }

  public onPost(pattern: string | RegExp, handler: MockHandler): this {
    return this.on("POST", pattern, handler);
  }

  public onPatch(pattern: string | RegExp, handler: MockHandler): this {
    return this.on("PATCH", pattern, handler);
  }

  public async request(options: HttpRequestOptions): Promise<HttpResponse> {
    if (options.signal?.aborted) {
      throw new Error("REQUEST_ABORTED");
    }

    this.recordedRequests.push({ ...options });

    const parsedUrl = new URL(options.url);
    const fullPathAndQuery = `${parsedUrl.pathname}${parsedUrl.search}`;

    for (const route of this.routes) {
      if (route.method !== options.method) {
        continue;
      }
      let matches = false;
      if (typeof route.pattern === "string") {
        matches =
          route.pattern === parsedUrl.pathname ||
          route.pattern === fullPathAndQuery ||
          options.url.includes(route.pattern);
      } else {
        matches = route.pattern.test(fullPathAndQuery) || route.pattern.test(options.url);
      }

      if (matches) {
        return await route.handler(options);
      }
    }

    // Default fallback if no route matched
    return {
      statusCode: 404,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        error: {
          code: "NOT_FOUND",
          message: `No mock route matched [${options.method}] ${options.url}`
        }
      })
    };
  }

  public getRecordedRequests(): readonly HttpRequestOptions[] {
    return [...this.recordedRequests];
  }

  public clear(): void {
    this.routes.length = 0;
    this.recordedRequests.length = 0;
  }
}

