const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { startRun, getRunFinal, getActiveRunIds } = require("../src/orchestrator/runManager");

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe("runManager", () => {
  it("a run that fails after reporting its error does not crash the server", async () => {
    const orchestrator = {
      runDiscussion: async ({ emitter }) => {
        await tick(1);
        emitter.emit("run-error", { message: "declined" });
        const err = new Error("declined");
        err.reportedToEmitter = true;
        throw err;
      }
    };
    const seen = [];
    const emitter = startRun("run-a", orchestrator, {});
    // Like the browser stream: stop listening after the first error.
    const onError = (d) => { seen.push(d.message); emitter.off("run-error", onError); };
    emitter.on("run-error", onError);
    await tick();
    assert.deepEqual(seen, ["declined"]);
  });

  it("an unreported failure is reported once, and nobody listening is fine", async () => {
    const orchestrator = { runDiscussion: async () => { await tick(1); throw new Error("no key"); } };
    const seen = [];
    const emitter = startRun("run-b", orchestrator, {});
    emitter.on("run-error", (d) => seen.push(d.message));
    await tick();
    assert.deepEqual(seen, ["no key"]);

    startRun("run-c", orchestrator, {}); // no listeners at all
    await tick();
  });

  it("a stray 'error' event does not crash the server", async () => {
    const orchestrator = { runDiscussion: async ({ emitter }) => { await tick(1); emitter.emit("error", new Error("stray")); } };
    startRun("run-d", orchestrator, {});
    await tick();
  });

  it("remembers how a run ended, for a stream that connects late", async () => {
    const failing = { runDiscussion: async () => { await tick(1); throw new Error("no key"); } };
    startRun("run-e", failing, {});
    await tick();
    assert.deepEqual(getRunFinal("run-e"), { event: "error", data: { message: "no key" } });

    const ok = { runDiscussion: async ({ emitter }) => { await tick(1); emitter.emit("run-complete", { runId: "run-f" }); } };
    startRun("run-f", ok, {});
    await tick();
    assert.equal(getRunFinal("run-f").event, "run-complete");
  });

  it("lists only runs still running, newest first, so a reload reattaches to the right one", async () => {
    let releaseB, releaseC;
    const quick = { runDiscussion: async () => { await tick(1); } };
    const slowB = { runDiscussion: () => new Promise((r) => { releaseB = r; }) };
    const slowC = { runDiscussion: () => new Promise((r) => { releaseC = r; }) };
    startRun("run-g-done", quick, { userId: "u1" });
    await tick();
    // run-g-done has finished; it lingers for late streams but is not active.
    startRun("run-g-b", slowB, { userId: "u1" });
    startRun("run-g-c", slowC, { userId: "u2" });
    const mine = (ids) => ids.filter((id) => id.startsWith("run-g-"));
    assert.deepEqual(mine(getActiveRunIds()), ["run-g-c", "run-g-b"]);
    assert.deepEqual(mine(getActiveRunIds("u1")), ["run-g-b"]);
    releaseC();
    await tick();
    assert.deepEqual(mine(getActiveRunIds()), ["run-g-b"]);
    releaseB();
    await tick();
    assert.deepEqual(mine(getActiveRunIds()), []);
  });
});
