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
  return trustProxyValue ? proxyaddr(req, trustProxy) : undefined;
}

/**
 * Returns what the proxy in front of Grist tells us about a request, for log lines about it: the
 * proxy's id for the request, and the client's address.
 */
export function getProxyLogMeta(req: IncomingMessage): log.ILogMeta {
  const meta: log.ILogMeta = {};
  const requestId = REQUEST_ID_HEADER && req.headers[REQUEST_ID_HEADER];
  if (requestId) { meta.requestId = requestId; }
  if (shouldLogClientIp) { meta.clientIp = proxyaddr(req, trustProxy); }
  return meta;
}
