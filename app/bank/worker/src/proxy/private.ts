// Refuse connections to private/loopback/link-local/multicast addresses, so an
// allowlisted name cannot be pointed at the internal network (DNS rebinding,
// bad DNS). Used as the `lookup` of the upstream sockets.
import net from 'node:net';
import dns from 'node:dns';

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['64:ff9b:1::', 48]] as const) blocked.addSubnet(a, p, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return true; // not an address: never connect
  if (family === 6 && /^::ffff:/i.test(address)) return true; // IPv4-mapped
  return blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export type LookupFn = (
  hostname: string,
  options: dns.LookupOptions,
  cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
) => void;

// `exempt`: exact hostnames allowed to resolve private (test only).
export function makeLookup(opts: { testMode?: boolean; exempt?: string[]; resolve?: typeof dns.lookup } = {}): LookupFn {
  const exempt = new Set((opts.exempt ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
  const resolve = opts.resolve ?? dns.lookup;
  return (hostname, options, cb) => {
    resolve(hostname, { ...options, all: true }, (err: NodeJS.ErrnoException | null, addrs: any) => {
      if (err) return cb(err, '');
      const skip = opts.testMode === true || exempt.has(hostname.toLowerCase());
      const ok = (addrs as dns.LookupAddress[]).filter((a) => skip || !isPrivateAddress(a.address));
      if (ok.length === 0) return cb(Object.assign(new Error('blocked address'), { code: 'EACCES' }), '');
      if (options.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}
