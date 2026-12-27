import { once } from "node:events";

/**
 * WHATWG Fetch bad ports list (https://fetch.spec.whatwg.org/#port-blocking).
 * Node.js undici fetch() rejects HTTP requests targeting any of these ports
 * with `TypeError: fetch failed` / `Error: bad port`.
 */
export const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

export function isFetchSafePort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535 && !FETCH_BAD_PORTS.has(port);
}

/**
 * Starts a local HTTP test server on an OS-assigned ephemeral port, deterministically
 * rejecting and retrying any port blocked by the WHATWG Fetch specification.
 * Rejected sockets are held open until a safe port is acquired so the OS cannot
 * immediately hand back the same forbidden port, then closed in `finally`.
 */
export async function listenOnFetchSafeServer(createAndListen, maxAttempts = 40) {
  const rejected = [];
  let succeeded = false;
  let active = null;
  try {
    for (let i = 0; i < maxAttempts; i++) {
      const server = createAndListen();
      active = server;
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") {
        rejected.push(server);
        active = null;
        throw new Error("Missing local test port.");
      }
      if (isFetchSafePort(address.port)) {
        succeeded = true;
        active = null;
        return { server, port: address.port };
      }
      rejected.push(server);
      active = null;
    }
    throw new Error(`Unable to allocate a Fetch-safe ephemeral port after ${maxAttempts} attempts.`);
  } finally {
    if (!succeeded && active) rejected.push(active);
    await Promise.all(
      rejected.map(
        (s) =>
          new Promise((resolve) => {
            try {
              s.closeAllConnections?.();
              s.close(() => resolve());
            } catch {
              resolve();
            }
          }),
      ),
    );
  }
}
