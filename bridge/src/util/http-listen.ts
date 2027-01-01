import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// https://fetch.spec.whatwg.org/#port-blocking — non-privileged ports only.
// Some Windows ephemeral ranges start at 1024. A successful bind there does
// not mean agents using Fetch can reach the advertised HTTP endpoint.
const restricted = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Retry only an OS-assigned unusable port. Never change a configured port or
 * retry a bind failure. The caller publishes the listener only after this resolves. */
export async function listenHttp(server: Server, host: string, requested: number): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requested, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const port = (server.address() as AddressInfo).port;
    if (requested !== 0 || (port >= 1024 && !restricted.has(port))) return port;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  throw new Error("Could not obtain a usable automatic HTTP port");
}
