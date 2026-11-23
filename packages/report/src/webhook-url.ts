/**
 * Webhooks make the server call a URL someone typed, so it must never reach a private address.
 * The check runs when the URL is saved, and again inside the connection's DNS lookup, so a name
 * that later resolves to an internal address is refused too.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}

const MAPPED_DOTTED = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;
const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

export function isPublicAddress(address: string): boolean {
  let ip = address.replace(/^\[|\]$/g, '').toLowerCase();
  const dotted = MAPPED_DOTTED.exec(ip);
  const hex = MAPPED_HEX.exec(ip);
  if (dotted) ip = dotted[1]!;
  else if (hex) {
    const n = (parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16);
    ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  const family = isIP(ip);
  if (!family) return false;
  return !blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Syntax rules: https on the default port, no credentials, no bare local names. */
export function parseWebhookUrl(raw: string): URL | { error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'Enter a full https:// URL' };
  }
  if (url.protocol !== 'https:') return { error: 'Webhooks must use https' };
  if (url.username || url.password) return { error: 'The URL cannot contain credentials' };
  if (url.port && url.port !== '443') return { error: 'Webhooks must use port 443' };
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) {
    if (!isPublicAddress(host)) return { error: 'The URL must be a public address' };
  } else if (!host.includes('.') || /\.(local|localhost|internal|test|invalid)$/.test(host)) {
    return { error: 'The URL must be a public address' };
  }
  return url;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** A DNS lookup for outgoing webhooks that fails if any answer is a private address. */
export function publicOnlyLookup(
  hostname: string,
  options: { all?: boolean } & Record<string, unknown>,
  callback: LookupCallback,
) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '');
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
      const refused: NodeJS.ErrnoException = new Error('Webhook host is not a public address');
      refused.code = 'EPRIVATEADDR';
      return callback(refused, '');
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

/** Save-time check: syntax, then what the name resolves to now. */
export async function checkWebhookUrl(raw: string): Promise<URL | { error: string }> {
  const url = parseWebhookUrl(raw);
  if (!(url instanceof URL)) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return url;
  return new Promise((resolve) => {
    publicOnlyLookup(host, {}, (err) =>
      resolve(err ? { error: 'The URL must resolve to a public address' } : url),
    );
  });
}
