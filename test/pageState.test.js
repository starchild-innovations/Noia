// What the two pages do after a reload: the built page's helpers
// (client/lib/runSession.js) and the plain page (public/app.js).
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");

// A stand-in for the browser's sessionStorage.
function fakeStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (k) => (items.has(k) ? items.get(k) : null),
    setItem: (k, v) => { items.set(k, String(v)); },
    removeItem: (k) => { items.delete(k); },
    items
  };
}

// The source of one top-level function in public/app.js.
function pageFunction(app, name) {
  const at = app.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.ok(at >= 0, `public/app.js has no function ${name}`);
  const end = app.indexOf("\n}\n", at);
  assert.ok(end > at);
  return app.slice(at, end + 3);
}

describe("Reattaching after a reload (built page)", () => {
  it("reattaches only to the run this tab started", async () => {
    const { rememberMyRun, runToReattach, forgetMyRun } = await import("../client/lib/runSession.js");
    const store = fakeStorage();
    // Someone else's run is going on the same server; this tab started none.
    assert.equal(runToReattach(["run-other"], store), null);

    rememberMyRun("run-mine", store);
    assert.equal(runToReattach(["run-other", "run-mine"], store), "run-mine");

    // Finished while the page was away: the stale id is dropped.
    assert.equal(runToReattach(["run-other"], store), null);
    assert.equal(store.items.size, 0);

    rememberMyRun("run-mine", store);
    forgetMyRun(store);
    assert.equal(runToReattach(["run-mine"], store), null);
  });

  it("works with storage turned off", async () => {
    const { rememberMyRun, runToReattach } = await import("../client/lib/runSession.js");
    const broken = { getItem() { throw new Error("off"); }, setItem() { throw new Error("off"); }, removeItem() { throw new Error("off"); } };
    rememberMyRun("run-mine", broken);
    assert.equal(runToReattach(["run-mine"], broken), null);
    assert.equal(runToReattach(["run-mine"], null), null);
  });

  it("shows the rounds the run already saved before the ones the stream is filling in", async () => {
    const { mergeFinishedRounds } = await import("../client/lib/runSession.js");
    const saved = [{ round: 1, messages: [{ agentId: "a" }] }, { round: 2, messages: [{ agentId: "a" }, { agentId: "b" }] }];
    const live = [{ round: 2, messages: [{ agentId: "b" }] }, { round: 3, messages: [{ agentId: "a" }] }];
    const merged = mergeFinishedRounds(saved, live);
    assert.deepEqual(merged.map((r) => r.round), [1, 2, 3]);
    // The saved copy of round 2 is complete; the live one missed what came before the reload.
    assert.equal(merged[1].messages.length, 2);
    assert.deepEqual(mergeFinishedRounds(undefined, live).map((r) => r.round), [2, 3]);
  });

  it("App.svelte uses those helpers and fills the view from the saved run", () => {
    const app = read("client/App.svelte");
    assert.match(app, /runToReattach\(active\.activeRunIds\)/);
    assert.match(app, /api\.getRun\(runId\)/);
    assert.match(app, /mergeFinishedRounds\(saved\.roundMessages, \$sseRounds\)/);
    assert.doesNotMatch(app, /activeRunIds\[0\]/);
    const form = read("client/components/DiscussionForm.svelte");
    assert.match(form, /rememberMyRun\(response\.runId\)/);
    const sse = read("client/lib/sse.js");
    // Forgotten when the server says the run ended; kept when the stream only
    // dropped (a reload closes it, and the browser reports an error first).
    const handler = (name) => sse.slice(sse.indexOf(`addEventListener("${name}"`), sse.indexOf("source.addEventListener(", sse.indexOf(`addEventListener("${name}"`) + 10) >>> 0);
    assert.match(handler("run-complete"), /forgetMyRun\(\);/);
    assert.match(handler("run-cancelled"), /forgetMyRun\(\);/);
    const onError = sse.slice(sse.indexOf('addEventListener("error"'));
    assert.match(onError.slice(0, onError.indexOf("} catch")), /forgetMyRun\(\);/);
    assert.doesNotMatch(sse.slice(sse.indexOf("function finishRun")), /forgetMyRun/);
    // A round already under way when the page joined still gets its replies.
    assert.equal((sse.match(/findOrAddRound\(updated, data\.round\)/g) || []).length, 2);
  });
});

describe("Reattaching after a reload (plain page)", () => {
  function plainCheck(activeRunIds, storage, savedRun) {
    const app = read("public/app.js");
    const log = [];
    const state = { activeRunId: null };
    const window = { sessionStorage: storage };
    const run = new Function(
      "window", "fetchJson", "state", "setFormLocked", "setRunningUI", "connectSSE", "showToast", "showSavedPartOfRun",
      `const MY_RUN_KEY = "noia.myRunId";\n${pageFunction(app, "forgetMyRun")}\n${pageFunction(app, "runToReattach")}\n${pageFunction(app, "checkActiveRuns")}\nreturn checkActiveRuns;`
    )(
      window,
      async (url) => {
        log.push(`get:${url}`);
        return url === "/api/discussions/active" ? { activeRunIds } : { run: savedRun };
      },
      state,
      (locked) => log.push(`locked:${locked}`),
      (id) => log.push(`running:${id}`),
      (id) => log.push(`stream:${id}`),
      () => {},
      (r) => log.push(`saved:${r.id}`)
    );
    return { run, log, state };
  }

  it("reattaches to this tab's run: Cancel button, saved rounds, then the stream", async () => {
    const storage = fakeStorage({ "noia.myRunId": "run-mine" });
    const { run, log, state } = plainCheck(["run-other", "run-mine"], storage, { id: "run-mine" });
    await run();
    assert.equal(state.activeRunId, "run-mine");
    assert.deepEqual(log, [
      "get:/api/discussions/active",
      "locked:true", // setFormLocked(true) is what un-hides the Cancel button
      "running:run-mine",
      "get:/api/runs/run-mine",
      "saved:run-mine",
      "stream:run-mine"
    ]);
  });

  it("leaves another user's run alone", async () => {
    const { run, log, state } = plainCheck(["run-other"], fakeStorage(), null);
    await run();
    assert.equal(state.activeRunId, null);
    assert.deepEqual(log, ["get:/api/discussions/active"]);
  });

  it("forgets the run when the server says it ended (not when the stream drops), and remembers one it starts", () => {
    const app = read("public/app.js");
    assert.doesNotMatch(pageFunction(app, "finishRun"), /forgetMyRun/);
    const stream = pageFunction(app, "connectSSE");
    for (const name of ["run-complete", "run-cancelled"]) {
      const at = stream.indexOf(`addEventListener("${name}"`);
      assert.match(stream.slice(at, stream.indexOf("});", at)), /forgetMyRun\(\);/, name);
    }
    const onError = stream.slice(stream.indexOf('addEventListener("error"'));
    assert.match(onError.slice(0, onError.indexOf("} catch")), /forgetMyRun\(\);/);
    assert.doesNotMatch(onError.slice(onError.indexOf("} catch"), onError.indexOf("finishRun")), /forgetMyRun/);
    assert.match(pageFunction(app, "onCreateRun"), /rememberMyRun\(runId\);/);
  });
});
