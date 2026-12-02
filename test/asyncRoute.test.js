const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { asyncRoute } = require("../src/middleware/asyncRoute");

describe("asyncRoute", () => {
  it("passes a thrown error to next instead of rejecting", async () => {
    let received = null;
    const route = asyncRoute(async () => { throw new Error("Not found."); });
    await new Promise((resolve) => route({}, {}, (err) => { received = err; resolve(); }));
    assert.equal(received.message, "Not found.");
  });

  it("passes a synchronous throw to next too", async () => {
    let received = null;
    const route = asyncRoute(() => { throw new Error("sync"); });
    await new Promise((resolve) => route({}, {}, (err) => { received = err; resolve(); }));
    assert.equal(received.message, "sync");
  });
});
