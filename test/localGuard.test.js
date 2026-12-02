const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createLocalGuard } = require("../src/middleware/localGuard");

function run(guard, { method = "GET", host = "127.0.0.1:3000", origin, fetchSite } = {}) {
  const headers = { host };
  if (origin !== undefined) headers.origin = origin;
  if (fetchSite) headers["sec-fetch-site"] = fetchSite;
  let status = 200;
  let passed = false;
  const res = { status(code) { status = code; return this; }, json() { return this; } };
  guard({ method, headers }, res, () => { passed = true; });
  return passed ? 200 : status;
}

describe("localGuard", () => {
  const guard = createLocalGuard();

  it("serves this computer's own page", () => {
    assert.equal(run(guard, { host: "localhost:3000" }), 200);
    assert.equal(run(guard, { host: "127.0.0.1:3000" }), 200);
    assert.equal(run(guard, { host: "[::1]:3000" }), 200);
  });

  it("allows same-origin posts and posts without an Origin (scripts, curl)", () => {
    assert.equal(run(guard, { method: "POST", origin: "http://127.0.0.1:3000" }), 200);
    assert.equal(run(guard, { method: "POST" }), 200);
  });

  it("refuses a cross-site form post (would start a paid run)", () => {
    assert.equal(run(guard, { method: "POST", origin: "https://evil.example" }), 403);
    assert.equal(run(guard, { method: "POST", origin: "null" }), 403);
    assert.equal(run(guard, { method: "DELETE", fetchSite: "cross-site" }), 403);
  });

  it("refuses requests addressed to another host name (DNS rebinding)", () => {
    assert.equal(run(guard, { host: "evil.example:3000" }), 403);
    assert.equal(run(guard, { method: "POST", host: "evil.example:3000", origin: "http://evil.example:3000" }), 403);
  });

  it("honours ALLOWED_HOSTS and CORS_ORIGIN", () => {
    const g = createLocalGuard({ allowedHosts: ["noia.example.com"], allowedOrigins: ["https://app.example.com"] });
    assert.equal(run(g, { host: "noia.example.com" }), 200);
    assert.equal(run(g, { method: "POST", host: "noia.example.com", origin: "https://app.example.com" }), 200);
  });
});
