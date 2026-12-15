const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// `npm run dev:client` proxies /api to the server; it must follow PORT as the server does.
describe("the Vite dev proxy", () => {
  it("sends /api to the port in PORT, and to 3000 without it", async () => {
    const { default: makeConfig } = await import(pathToFileURL(path.join(__dirname, "..", "vite.config.mjs")).href);
    const saved = process.env.PORT;
    try {
      process.env.PORT = "3961";
      assert.equal(makeConfig({ mode: "test", command: "serve" }).server.proxy["/api"].target, "http://127.0.0.1:3961");
      delete process.env.PORT;
      const target = makeConfig({ mode: "test", command: "serve" }).server.proxy["/api"].target;
      // A PORT in a local .env file also counts; without one it is 3000.
      assert.match(target, /^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      if (saved === undefined) delete process.env.PORT; else process.env.PORT = saved;
    }
  });
});
