import { FluxuError } from './error';

// ----------------------------------------------------------------------

type HttpRequestParams = {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  /** objects are sent as JSON; strings (SOAP/XML, form) and bytes are sent as they are */
  body?: unknown;
  timeoutMs?: number;
  /** extra attempts on network errors, timeouts, 429 and 5xx */
  retries?: number;
};

const RETRY_DELAY_MS = 2_000;

// ----------------------------------------------------------------------

/**
 * `fetch` with timeout, retry and a FluxuError on every non-2xx — the body of
 * the failed response goes in `error`, so it ends up in sync_job.
 */
export const httpRequest = async ({
  url,
  method = 'GET',
  headers = {},
  body,
  timeoutMs = 30_000,
  retries = 2,
}: HttpRequestParams): Promise<Response> => {
  const isRawBody = typeof body === 'string' || body instanceof Uint8Array;
  const isJsonBody = body !== undefined && !isRawBody;

  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(isJsonBody ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: isJsonBody
          ? JSON.stringify(body)
          : (body as string | Uint8Array<ArrayBuffer> | undefined),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) return res;

      const isRetryable = res.status === 429 || res.status >= 500;
      if (isRetryable && attempt < retries) {
        await sleep(RETRY_DELAY_MS * (attempt + 1));
        continue;
      }

      throw new FluxuError({
        status: res.status,
        message: `(httpRequest) ${method} ${stripQuery(url)} → HTTP ${res.status}`,
        error: await res.text().catch(() => null),
      });
    } catch (error) {
      if (error instanceof FluxuError) throw error;
      // network error / timeout
      if (attempt < retries) {
        await sleep(RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
      throw new FluxuError({
        status: 500,
        message: `(httpRequest) ${method} ${stripQuery(url)} failed.`,
        error,
      });
    }
  }
};

/** `httpRequest` + JSON body. Validate the result with zod at the call site. */
export const httpJson = async (params: HttpRequestParams): Promise<unknown> =>
  (await httpRequest(params)).json();

// ----------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** query strings may carry tokens: keep them out of the logs */
const stripQuery = (url: string) => url.split('?')[0];
