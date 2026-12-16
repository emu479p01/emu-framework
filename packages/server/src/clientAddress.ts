import { isIPv4, isIPv6 } from 'node:net';

/**
 * Key used to count requests per client. One IPv6 host normally controls a whole /64, so IPv6
 * addresses are counted by that prefix; IPv4-mapped addresses are counted as IPv4.
 */
export function clientAddressKey(ip: string): string {
  const address = ip.split('%')[0]!;
  if (!isIPv6(address)) return ip;
  const parts = address.toLowerCase().split('::');
  const groups = (part: string | undefined): number[] => (part ? part.split(':') : []).flatMap((group) => {
    if (!isIPv4(group)) return [parseInt(group, 16)];
    const [a, b, c, d] = group.split('.').map(Number) as [number, number, number, number];
    return [(a << 8) | b, (c << 8) | d];
  });
  const head = groups(parts[0]);
  const tail = groups(parts[1]);
  const full = [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  if (full.slice(0, 5).every((group) => group === 0) && full[5] === 0xffff) {
    return [full[6]! >> 8, full[6]! & 0xff, full[7]! >> 8, full[7]! & 0xff].join('.');
  }
  return `${full.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}
