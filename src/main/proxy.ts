import { ProxyAgent, fetch as undiciFetch } from "undici";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** Read the outbound proxy from the standard env vars. */
export function envProxyUrl(): string | undefined {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy
  );
}

/**
 * A `fetch` implementation that routes through the configured corporate
 * proxy when one is present in the environment; otherwise the passed-in
 * fetch is returned untouched.
 *
 * Node's global fetch ignores HTTP(S)_PROXY by default. Installing an
 * EnvHttpProxyAgent as the global dispatcher of the *npm* undici copy does
 * not reach Node's built-in fetch (separate module instances), so the only
 * reliable pattern is to call the undici package's own fetch with a
 * ProxyAgent built from the same instance.
 *
 * Used by the main process community-registry fetches (api.github.com /
 * raw.githubusercontent.com), which failed with "Couldn't load the community
 * registry. fetch failed" on networks that block direct egress.
 *
 * Known limitation: ProxyAgent does not parse NO_PROXY. The registry hosts
 * are never on a bypass list, so this is safe for that traffic; do not use
 * this wrapper for arbitrary localhost traffic without checking NO_PROXY.
 */
export function createProxiedFetch(request: FetchLike = fetch): FetchLike {
  const proxy = envProxyUrl();
  if (!proxy) return request;
  const agent = new ProxyAgent(proxy);
  return (input, init) =>
    // undici's Response implements the spec surface used by callers
    // (.ok, .status, .json, .arrayBuffer); its type is structurally
    // narrower than lib.dom's, so cast at the boundary.
    undiciFetch(
      input as string | URL,
      {
        ...init,
        dispatcher: agent,
      } as Parameters<typeof undiciFetch>[1],
    ) as unknown as Promise<Response>;
}
