import { appSettings } from "app/server/lib/AppSettings";
import log from "app/server/lib/log";

import ipAddr from "ipaddr.js";
import memoize from "lodash/memoize";
import fetch, { RequestInit } from "node-fetch";
import { ProxyAgent, ProxyAgentOptions } from "proxy-agent";
import { RequestFilteringHttpAgent, RequestFilteringHttpsAgent } from "request-filtering-agent";

const v6BracketedAddress = /^\[(.*)\]$/;
function stripIpv6Brackets(destination: string): string {
  return destination.replace(v6BracketedAddress, "$1");
}

type IpAddress = ipAddr.IPv4 | ipAddr.IPv6;

function parseIp(value: string): IpAddress | undefined {
  // IPv6 addresses taken from a URI hostname arrive wrapped in square brackets, which ipaddr.js
  // does not accept.
  const address = stripIpv6Brackets(value);
  // ipaddr.js also accepts inet_aton shorthand such as "2130706433", "0x7f000001" or "10/8" - don't allow them.
  if (!address.includes(":") && !ipAddr.IPv4.isValidFourPartDecimal(address)) {
    return undefined;
  }
  try {
    return ipAddr.parse(address);
  } catch (e) {
    return undefined;
  }
}

/**
 * Returns true if requests to `requestUrl` should skip the proxy according to a
 * `no_proxy`-style bypass list, using the de-facto standard semantics:
 *
 *  - the list is separated by commas and/or whitespace;
 *  - `*` on its own bypasses the proxy for every host;
 *  - an entry matches when it equals the request host or is a dot-suffix of it
 *    (a leading dot on the entry is not significant: `.example.com` == `example.com`);
 *  - an optional `:port` suffix on an entry must match the request's port
 *    (defaulting to 80 for http and 443 for https).
 *
 * Matching is case-insensitive on the host.
 */
export function shouldProxyBypass(requestUrl: URL | string, noProxy: string | undefined): boolean {
  if (!noProxy) { return false; }
  const url = new URL(requestUrl);
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");

  for (let entry of noProxy.split(/[\s,]+/)) {
    if (!entry) { continue; }
    if (entry === "*") { return true; }
    entry = entry.toLowerCase();
    // A port suffix is only recognized after a bracketed IPv6 address ("[::1]:8080") or a host
    // with no other colon ("example.com:8080"); a bare IPv6 address ("::1") has no port.
    const portMatch = /^\[(.*)\]:(\d+)$/.exec(entry) || /^([^:]*):(\d+)$/.exec(entry);
    if (portMatch) {
      if (portMatch[2] !== port) { continue; }
      entry = portMatch[1];
    }
    entry = stripIpv6Brackets(entry).replace(/^\.+/, "");
    if (!entry) { continue; }
    if (host === entry || host.endsWith("." + entry)) {
      return true;
    }
  }
  return false;
}

/**
 * GristProxyAgent derives from ProxyAgent which is a class that is responsible for proxying the request using either
 * HttpProxyAgent or HttpsProxyAgent (or other supported proxy agents)
 * depending on the URL requested when using fetch().
 *
 * We configure the getProxyForUrl to not let ProxyAgent magically read the env variables
 * itself (using `proxy-from-env` module), we already do that ourselves and need to keep the control for that.
 *
 * `noProxy` holds a `no_proxy`-style bypass list (see `shouldProxyBypass`); requests whose URL
 * matches it are made directly instead of through the proxy.
 */
export class GristProxyAgent extends ProxyAgent {
  constructor(public readonly proxyUrl: string, public readonly noProxy?: string,
    opts?: Omit<ProxyAgentOptions, "getProxyForUrl">) {
    super({
      ...opts,
      getProxyForUrl: (url: string) => shouldProxyBypass(url, this.noProxy) ? "" : this.proxyUrl,
    });
  }
}

export function getProxyAgentConfiguration() {
  const proxyForTrustedRequestsUrl = appSettings.section("proxy").readString({
    envVar: ["HTTPS_PROXY", "https_proxy"],
    preferredEnvVar: "HTTPS_PROXY",
  });

  const proxyForUntrustedRequestsUrl = appSettings.section("proxy").readString({
    envVar: ["GRIST_PROXY_FOR_UNTRUSTED_URLS", "GRIST_HTTPS_PROXY"],
    preferredEnvVar: "GRIST_PROXY_FOR_UNTRUSTED_URLS",
  });

  const noProxy = appSettings.section("proxy").readString({
    envVar: ["NO_PROXY", "no_proxy"],
    preferredEnvVar: "NO_PROXY",
  });

  return {
    proxyForTrustedRequestsUrl,
    proxyForUntrustedRequestsUrl,
    noProxy,
  };
}

export function generateProxyAgents() {
  const { proxyForTrustedRequestsUrl, proxyForUntrustedRequestsUrl, noProxy } = getProxyAgentConfiguration();

  if (process.env.GRIST_HTTPS_PROXY) {
    log.warn("GRIST_HTTPS_PROXY is deprecated in favor of GRIST_PROXY_FOR_UNTRUSTED_URLS. " +
      `Please rather set GRIST_PROXY_FOR_UNTRUSTED_URLS="${proxyForUntrustedRequestsUrl}"`);
  }

  return {
    trusted: proxyForTrustedRequestsUrl ? new GristProxyAgent(proxyForTrustedRequestsUrl, noProxy) : undefined,
    // no_proxy deliberately does not apply to the untrusted proxy: a configured untrusted proxy
    // disables Grist-side IP filtering (see fetchUntrustedWithAgent), so letting user-supplied
    // URLs bypass it would let them reach internal addresses that are otherwise blocked.
    untrusted: (proxyForUntrustedRequestsUrl && proxyForUntrustedRequestsUrl !== "direct") ?
      new GristProxyAgent(proxyForUntrustedRequestsUrl) : undefined,
  };
}

/**
 *
 * Check whether there is explicit proxy configuration for untrusted
 * requests (regardless of whether it is to set a proxy, or to use
 * direct requests)
 *
 */
export function isUntrustedRequestBehaviorSet() {
  const config = getProxyAgentConfiguration();
  return config.proxyForUntrustedRequestsUrl !== undefined;
}

// Instantiate all the possible agents at startup.
export const agents = generateProxyAgents();

/**
 * Thrown when a request to a user-supplied URL is refused by our own
 * safeguards: the destination resolved to an internal-network address that we
 * block by default.
 *
 * Distinct from ordinary transport errors so callers (notably the webhook
 * retry loop) can treat it as terminal rather than retrying.
 */
export class UntrustedUrlBlockedError extends Error {
  public cause?: Error;

  constructor(message: string, cause?: Error) {
    super(message);
    this.name = "UntrustedUrlBlockedError";
    this.cause = cause;
  }
}

// An address paired with a prefix length, as returned by ipAddr.parseCIDR. A plain IP is
// represented as its own full-length prefix (/32 or /128), so one list covers IPs and ranges.
type IpAddressWithPrefix = [IpAddress, number];

function fullPrefixLength(address: IpAddress): number {
  return address.kind() === "ipv4" ? 32 : 128;
}

function parseIpWithPrefix(value: string): IpAddressWithPrefix | undefined {
  const ip = parseIp(value);
  return ip ? [ip, fullPrefixLength(ip)] : undefined;
}

function parseCIDRRange(potentialRange: string): IpAddressWithPrefix | undefined {
  // No square bracket stripping for value - CIDR ranges can never come from URI hostnames.
  // ipaddr.js also accepts inet_aton shorthand such as "2130706433", "0x7f000001" or "10/8" - don't allow them.
  if (!potentialRange.includes(":") && !ipAddr.IPv4.isValidCIDRFourPartDecimal(potentialRange)) {
    return undefined;
  }
  try {
    return ipAddr.parseCIDR(potentialRange);
  } catch (e) {
    return undefined;
  }
}

function parseIpOrRange(entry: string): IpAddressWithPrefix | undefined {
  // A CIDR range (accepted by ipAddr.js) will always have "/" in, so we can pick the parser based
  // on its presence.
  return entry.includes("/") ? parseCIDRRange(entry) : parseIpWithPrefix(entry);
}

/**
 * Reads the IPs and CIDR ranges that are exempt from the default block on internal /
 * special-range addresses. The "*" wildcard disables filtering entirely.
 */
export const getEgressAllowedInternalIpsConfig = memoize(() => {
  const envVar = "GRIST_EGRESS_ALLOWED_INTERNAL_IPS";
  const rawInternalIps = appSettings.section("integrations").flag("egressAllowedInternalIps").requireString({
    envVar,
    defaultValue: "",
  });

  const normalized: string[] = [];
  const dropped: string[] = [];

  const entries = rawInternalIps.split(",").map(value => value.trim()).filter(Boolean);
  // "*" disables filtering entirely - only allow it by itself, so the user's intent is unambiguous
  if (entries.length === 1 && entries[0] === "*") {
    return { envVar, allowAll: true, normalized };
  }

  for (const entry of entries) {
    // Normalize everything to an IP range - keeps code simple, and forces request-filtering-agent
    // to compare using `ipAddr.match()` rather than raw string comparison.
    // Raw string comparison can be an issue when IPv6 has multiple valid representations.
    const parsedEntry = parseIpOrRange(entry);
    if (parsedEntry === undefined) {
      dropped.push(entry);
      continue;
    }
    normalized.push(`${parsedEntry[0].toString()}/${parsedEntry[1]}`);
  }

  if (dropped.length > 0) {
    log.warn(`${envVar}: ignoring entries that are not an IP address or a CIDR range: ` +
      dropped.join(", "));
  }

  return { envVar, allowAll: false, normalized };
});

// Read eagerly rather than on the first fetch, so a misconfigured value shows early in the logs
getEgressAllowedInternalIpsConfig();

// Build the agent pair once rather than per request - the https agent keeps a TLS session cache, so
// repeat requests to the same host can resume a session
const getFilteringAgents = memoize(() => {
  const options = { allowIPAddressList: [...getEgressAllowedInternalIpsConfig().normalized] };
  return {
    http: new RequestFilteringHttpAgent(options),
    https: new RequestFilteringHttpsAgent(options),
  };
});

export function clearEgressCaches() {
  getEgressAllowedInternalIpsConfig.cache.clear();
  getFilteringAgents.cache.clear();
}

// request-filtering-agent signals a blocked target by throwing an Error whose
// message looks like "DNS lookup <addr> is not allowed. Because, ...". It
// exposes no error class or code, so we detect it by that shape. Anchored on
// both "DNS lookup" and "is not allowed" so it also covers deny-list wording,
// and won't silently break if the trailing reason text changes.
// This needs to be correct, as it prevents webhooks from retrying / re-queuing
// messages that will never succeed.
function isRequestFilteringBlockError(e: unknown): e is Error {
  return e instanceof Error && /DNS lookup .* is not allowed/.test(e.message);
}

/**
 * Fetch a user-supplied ("untrusted") URL with our egress safeguards applied.
 *
 * node-fetch v2 accepts `agent` as a function and calls it for the initial
 * request AND for every redirect target it follows, so these rules are
 * enforced on every hop:
 *   1. Internal / special-range addresses (loopback, private network, link
 *      local, cloud metadata, etc.) are blocked by default.
 *   2. An entry in GRIST_EGRESS_ALLOWED_INTERNAL_IPS (an IP or a CIDR range)
 *      lifts the block for the addresses it covers.
 *   3. GRIST_EGRESS_ALLOWED_INTERNAL_IPS set to "*", and nothing else,
 *      disables internal-address filtering entirely.
 *   4. A configured untrusted proxy disables Grist-side IP filtering, as the
 *      proxy then owns the egress policy.
 *
 * Throws {@link UntrustedUrlBlockedError} when a hop is blocked as an
 * internal-network target.
 */
export async function fetchUntrustedWithAgent(requestUrl: URL | string, options?: Omit<RequestInit, "agent">) {
  const parsedRequestUrl = new URL(requestUrl);
  // node-fetch v2 hands the factory a legacy url.parse() object rather than a WHATWG URL, so only
  // `protocol` can be relied on here.
  const agentFactory = (parsedUrl: Pick<URL, "protocol">) => {
    // No IP filtering if proxy agent is in use - the proxy owns the egress policy.
    const proxyAgent = agents.untrusted;
    if (proxyAgent) {
      return proxyAgent;
    }

    // Disabled filtering if everything is allowed through
    if (getEgressAllowedInternalIpsConfig().allowAll) {
      return undefined;
    }

    // request-filtering-agent resolves DNS entries to ensure they aren't hitting a protected IP.
    const filteringAgents = getFilteringAgents();
    return parsedUrl.protocol === "https:" ? filteringAgents.https : filteringAgents.http;
  };

  try {
    return await fetch(requestUrl, { ...options, agent: agentFactory });
  } catch (e) {
    if (isRequestFilteringBlockError(e)) {
      const blockedError = new UntrustedUrlBlockedError(
        `URL blocked (internal network target): original url was "${parsedRequestUrl.origin}". ` +
        `Add its address or range to GRIST_EGRESS_ALLOWED_INTERNAL_IPS to allow it.`, e,
      );
      // Log our own origin-only message instead of node-fetch's, as it embeds the full url with query string
      log.warn(blockedError.message);
      throw blockedError;
    }
    const proxyAgent = agents.untrusted;
    if (proxyAgent) {
      const error = e as { code?: string, name?: string } | undefined;
      // Include info helpful for diagnosing issues (but not the potentially sensitive full requestUrl, which may
      // also be in the error message).
      log.rawWarn(`ProxyAgent error: ${error?.code ?? error?.name ?? "unknown"}`,
        { proxy: proxyAgent.proxyUrl, reqProtocol: parsedRequestUrl.protocol, requestHost: parsedRequestUrl.origin });
    }
    throw e;
  }
}
