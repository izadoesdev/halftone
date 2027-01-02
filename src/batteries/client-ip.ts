import { isIP } from "../core/is-ip";
import { requirePositiveInt } from "../core/http-utils";
import { getRequestScope, refuseInSharedWork } from "../core/request-scope";

export type ClientIpOptions = { ipv6Prefix?: number | false };

const TRUST_PROXY_OPT_ERR = "Set trustProxy on Site (Site.trustProxy), not on rateLimit() or clientIp().";
export const rejectTrustProxyOpt = (opts?: object) => {
  if (opts && "trustProxy" in opts && (opts as { trustProxy?: unknown }).trustProxy !== undefined) {
    throw new Error(TRUST_PROXY_OPT_ERR);
  }
};

export const checkIpv6Prefix = (prefix: number | false = 64) =>
  prefix === false ? false : requirePositiveInt(prefix, "ipv6Prefix", 128);

function bucketIp(raw: string, prefix: number | false): string | null {
  // Without the zone of a link-local address, such as "%eth0". It names a network card of this server, not a visitor.
  const addr = raw.trim().split("%", 1)[0]!;
  const kind = isIP(addr);
  if (!kind) return null;
  if (kind === 4) return addr;
  const host = URL.parse(`http://[${addr}]`)?.hostname.slice(1, -1);
  if (!host) return null;
  const [left, right] = host.split("::").map((part) => (part ? part.split(":").map((hex) => parseInt(hex, 16)) : []));
  const groups = right ? [...left!, ...Array(8 - left!.length - right.length).fill(0), ...right] : left!;
  if (!(groups[0]! | groups[1]! | groups[2]! | groups[3]! | groups[4]!) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  }
  if (prefix === false || prefix === 128) return host;
  const masked = groups.map((group, idx) => {
    const bits = Math.max(0, Math.min(16, prefix - idx * 16));
    return (bits ? group & ((0xffff << (16 - bits)) & 0xffff) : 0).toString(16);
  });
  return `${masked.join(":")}/${prefix}`;
}

export function clientIp(_req?: Request, opts?: ClientIpOptions): string {
  rejectTrustProxyOpt(opts);
  const prefix = checkIpv6Prefix(opts?.ipv6Prefix);
  const scope = getRequestScope();
  refuseInSharedWork("client IP");
  if (!scope) throw new Error("clientIp() requires an active request scope.");
  const resolved = scope.client?.ip ?? scope.peerIp;
  return bucketIp(resolved, prefix) ?? "unknown";
}
