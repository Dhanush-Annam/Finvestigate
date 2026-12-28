// Preload for CI checks. Keep loopback HTTP and local IPC available to the tests.
const { Socket } = require("node:net");
const local = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === "object" ? options.host : args[1];
  if (typeof host === "string" && !local.has(host)) {
    throw new Error("External connections are disabled during verification");
  }
  return connect.apply(this, args);
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (request, ...args) => {
  if (!local.has(new URL(request.url ?? request).hostname)) {
    throw new Error("External requests are disabled during verification");
  }
  return originalFetch(request, ...args);
};
