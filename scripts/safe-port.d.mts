import type { Server } from "node:http";

export declare const FETCH_BAD_PORTS: ReadonlySet<number>;
export declare function isFetchSafePort(port: number): boolean;
export declare function listenOnFetchSafeServer<T extends Server = Server>(
  createAndListen: () => T,
  maxAttempts?: number,
): Promise<{ server: T; port: number }>;
