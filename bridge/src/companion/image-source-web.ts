import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import tls from "node:tls";
import type { IncomingMessage } from "node:http";

// This is intentionally narrower than the general fetch_url tool. No auth,
// browser cookies, proxy config, search strings, redirects, ports or userinfo.
export const referenceLimit = 8 * 1024 * 1024;
const blocked = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) blocked.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["2620:4f:8000::", 48],
  ["3ffe::", 16], ["3fff::", 20],
] as const) blocked.addSubnet(address, bits, "ipv6");

function publicAddress(address: string, family: number): boolean {
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, "ipv4");
  // Restrict to global unicast. Deny mapped IPv4 (even public), NAT64,
  // scoped addresses and transition/tunnelling ranges, not just ::1.
  return family === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !blocked.check(address, "ipv6");
}

async function resolveHost(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    dns.lookup(host, { all: true, verbatim: true }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
  if (!addresses.length || addresses.some(a => !publicAddress(a.address, a.family))) throw new Error("Non-public image address");
  return addresses.find(a => a.family === 4) ?? addresses[0];
}

/** One lookup of all addresses, then connect to a validated IP literal. Pass
 * the original host only for HTTP Host and TLS SNI/certificate validation. */
export async function publicImage(url: URL, cancel: AbortSignal, authorize: () => void) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(15_000)]);
  const { address, family } = await resolveHost(url.hostname, signal);
  signal.throwIfAborted();
  authorize();
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    https.get({
      agent: false, hostname: address, family, port: 443, path: url.pathname,
      servername: url.hostname, rejectUnauthorized: true, signal,
      checkServerIdentity: (_, cert) => tls.checkServerIdentity(url.hostname, cert),
      headers: { Host: url.hostname, Accept: "image/png,image/jpeg,image/webp", "Accept-Encoding": "identity" },
    }, resolve).on("error", reject);
  });
  try {
    const mimeType = res.headers["content-type"]?.split(";")[0].trim().toLowerCase();
    if (res.statusCode !== 200 || !mimeType || !/^image\/(?:png|jpeg|webp)$/.test(mimeType) ||
        (res.headers["content-encoding"] ?? "identity") !== "identity") throw new Error("Not a public image");
    const length = res.headers["content-length"];
    if (length !== undefined && (!/^\d{1,8}$/.test(length) || Number(length) > referenceLimit)) throw new Error("Image too large");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      size += chunk.length;
      if (size > referenceLimit) throw new Error("Image too large");
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    if (!size || !res.complete || (length && Number(length) !== size)) throw new Error("Incomplete image");
    return { bytes: Buffer.concat(chunks, size), mimeType };
  } finally {
    res.destroy();
  }
}
