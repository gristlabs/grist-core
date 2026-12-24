import { appSettings } from "app/server/lib/AppSettings";
import log from "app/server/lib/log";

import { IncomingMessage } from "http";

import proxyaddr from "proxy-addr";

// The proxies whose X-Forwarded-For header we believe. An invalid list stops the server at startup.
const trustProxyValue = appSettings.section("proxy").flag("trust").readString({ envVar: "GRIST_TRUST_PROXY" });
const trustProxy = proxyaddr.compile(trustProxyValue ? trustProxyValue.split(",").map(a => a.trim()) : []);

const shouldLogClientIp = appSettings.section("log").flag("clientIp").readBool({
  envVar: "GRIST_LOG_CLIENT_IP",
  defaultValue: false,
});

// The name of the header in which a proxy in front of Grist identifies each request, if any.
export const REQUEST_ID_HEADER = appSettings.section("log").flag("requestIdHeader").readString({
  envVar: "GRIST_REQUEST_ID_HEADER",
})?.toLowerCase();

/**
 * Returns the client's address as the proxies we trust report it, if we were told of any proxies.
 */
export function getTrustedClientIp(req: IncomingMessage): string | undefined {
  return trustProxyValue ? getClientIp(req) : undefined;
}

/**
 * Returns what the proxy in front of Grist tells us about a request, for log lines about it: the
 * proxy's id for the request, and the client's address.
 */
export function getProxyLogMeta(req: IncomingMessage): log.ILogMeta {
  const meta: log.ILogMeta = {};
  const requestId = REQUEST_ID_HEADER && req.headers[REQUEST_ID_HEADER];
  if (requestId) { meta.requestId = requestId; }
  if (shouldLogClientIp) { meta.clientIp = getClientIp(req); }
  return meta;
}

function getClientIp(req: IncomingMessage): string | undefined {
  // A request can lose its socket: proxyHttpRequest() streams requests to doc workers, and a
  // failure may cause Node to null req.socket. proxyaddr() would throw for such a request.
  if (!req.socket) { return undefined; }
  try {
    return proxyaddr(req, trustProxy);
  } catch (e) {
    // Not expected, but this runs while logging requests, where an error could crash the server.
    log.warn("proxyLogMeta: failed to get client address: %s", e);
    return undefined;
  }
}
