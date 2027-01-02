// What the two pages do after a reload and when a template is saved: the built
// page's helpers (client/lib) and the plain page (public/app.js).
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

  it("the usage page's last 30 days are calendar days", async () => {
    const { recentDays } = await import("../client/lib/utils.js");
    const byDay = { "2025-12-31": 1, "2026-12-03": 2, "2026-12-04": 3, "2027-01-02": 4 };
    const days = recentDays(byDay, 30, new Date("2027-01-02T14:00:00Z")).map(([day]) => day);
    assert.deepEqual(days, ["2027-01-02", "2026-12-04"]);
    assert.match(read("client/components/UsageDashboard.svelte"), /recentDays\(data\.byDay, 30\)/);
  });

  it("the page says when the background research failed", async () => {
    const { researchFailedMessage } = await import("../client/lib/utils.js");
    assert.equal(researchFailedMessage("Tavily could not be reached"), "This discussion has no background research from the web: Tavily could not be reached.");
    assert.match(read("client/lib/sse.js"), /if \(data\.error\) addToast\(researchFailedMessage\(data\.error\)/);
    assert.match(read("client/components/DiscussionRun.svelte"), /researchFailedMessage\(run\.metadata\.researchError\)/);
  });

  it("App.svelte uses those helpers and fills the view from the saved run", () => {
    const app = read("client/App.svelte");
    assert.match(app, /runToReattach\(active\.activeRunIds\)/);
    assert.match(app, /await showSavedPart\(runId\)/);
    assert.doesNotMatch(app, /activeRunIds\[0\]/);
    const form = read("client/components/DiscussionForm.svelte");
    assert.match(form, /rememberMyRun\(response\.runId\)/);
    const sse = read("client/lib/sse.js");
    assert.match(sse, /mergeFinishedRounds\(saved\.roundMessages, live\)/);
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

describe("Saving a template with a stages field that cannot be read", () => {
  function plainPageSave(stagesText) {
    const app = read("public/app.js");
    const seen = { requests: [], toasts: [], prompts: 0 };
    const save = new Function(
      "document", "prompt", "fetchJson", "showToast", "els", "loadTemplates",
      `${pageFunction(app, "readStagesField")}\n${pageFunction(app, "onSaveTemplate")}\nreturn onSaveTemplate;`
    )(
      { getElementById: (id) => (id === "stagesInput" ? { value: stagesText } : { checked: false }) },
      () => { seen.prompts += 1; return "My template"; },
      async (url, options) => { seen.requests.push({ url, body: JSON.parse(options.body) }); return {}; },
      (message, kind) => seen.toasts.push({ message, kind }),
      { topicInput: { value: "A topic" }, roundsInput: { value: "4" } },
      async () => {}
    );
    return save().then(() => seen);
  }

  it("the plain page saves nothing and says why", async () => {
    for (const broken of ['[{"name": "debate"', '{"name": "debate"}', "debate, review"]) {
      const seen = await plainPageSave(broken);
      assert.deepEqual(seen.requests, [], broken);
      assert.equal(seen.prompts, 0, "it must not ask for a name first");
      assert.equal(seen.toasts.length, 1);
      assert.equal(seen.toasts[0].kind, "error");
      assert.match(seen.toasts[0].message, /^Not saved: the stages field is not a valid JSON list/);
    }
  });

  it("the plain page still saves readable stages, and a template with none", async () => {
    const withStages = await plainPageSave('[{"name": "debate"}]');
    assert.equal(withStages.requests.length, 1);
    assert.deepEqual(withStages.requests[0].body.stages, [{ name: "debate" }]);
    assert.deepEqual(withStages.toasts, [{ message: "Template saved.", kind: undefined }]);

    const none = await plainPageSave("   ");
    assert.equal(none.requests.length, 1);
    assert.equal(none.requests[0].body.stages, null);
  });

  it("the built page uses the same check before it asks for a name", async () => {
    const { readStagesField } = await import("../client/lib/utils.js");
    assert.deepEqual(readStagesField(""), { stages: null });
    assert.deepEqual(readStagesField(' [{"name":"debate"}] '), { stages: [{ name: "debate" }] });
    for (const broken of ["[broken", '{"a":1}', "7"]) {
      const result = readStagesField(broken);
      assert.equal(result.stages, undefined);
      assert.match(result.error, /^Not saved: the stages field is not a valid JSON list/);
    }
    // The same words on both pages.
    assert.ok(read("public/app.js").includes(readStagesField("[broken").error));

    const section = read("client/components/TemplateSection.svelte");
    const check = section.indexOf("readStagesField(stagesRaw)");
    assert.ok(check > 0, "TemplateSection does not check the stages field");
    assert.ok(check < section.indexOf('prompt("Template name:")'));
    assert.doesNotMatch(section, /JSON\.parse\(stagesRaw\)/);
  });
});

describe("What the Share button says", () => {
  it("claims a change of who sees the template only when there is one", async () => {
    const { shareMessage } = await import("../client/lib/utils.js");
    assert.equal(shareMessage({ shared: true, openBecause: null }), "Template shared with all users.");
    assert.equal(shareMessage({ shared: false, openBecause: null }), "Template unshared.");
    assert.equal(shareMessage({ shared: false, openBecause: "login is off" }),
      "Template no longer marked as shared. Everyone can see it either way, because login is off.");
    assert.match(read("client/components/TemplateSection.svelte"), /addToast\(shareMessage\(await api\.shareTemplate\(selectedId, newShared\)\)\)/);
  });
});

describe("Saved notes on the built page after a reload", () => {
  it("loads a run's saved notes once and shows each on its own message", async () => {
    const { loadAnnotations, forgetAnnotations, annotationsFor, mergeAnnotations } = await import("../client/lib/annotations.js");
    const notes = [
      { id: "ann-1", round: 1, agentId: "skeptical-reviewer", text: "first" },
      { id: "ann-2", round: 2, agentId: "skeptical-reviewer", text: "second" },
      { id: "ann-3", round: 1, agentId: "research-synthesizer", text: "third" }
    ];
    const asked = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      asked.push(url);
      if (url.includes("run-broken")) return { ok: false, json: async () => ({ error: "Not found." }) };
      return { ok: true, json: async () => ({ annotations: notes }) };
    };
    try {
      // Every message card of a run asks; one request serves them all.
      const [a, b] = await Promise.all([loadAnnotations("run-1"), loadAnnotations("run-1")]);
      assert.deepEqual(asked, ["/api/runs/run-1/annotations"]);
      assert.equal(a, b);
      assert.deepEqual(annotationsFor(a, 1, "skeptical-reviewer").map((n) => n.id), ["ann-1"]);
      assert.deepEqual(annotationsFor(a, 3, "skeptical-reviewer"), []);

      // After a note is added or deleted the list is fetched again.
      forgetAnnotations("run-1");
      await loadAnnotations("run-1");
      assert.equal(asked.length, 2);

      // A failed load shows no notes and is not kept.
      assert.deepEqual(await loadAnnotations("run-broken"), []);
      assert.deepEqual(await loadAnnotations("run-broken"), []);
      assert.equal(asked.filter((u) => u.includes("run-broken")).length, 2);
      assert.deepEqual(await loadAnnotations(null), []);
    } finally {
      globalThis.fetch = realFetch;
    }

    // A note added on the page while the saved ones were loading is kept, once.
    const shown = [{ id: "ann-9", text: "new" }, { id: "ann-1", text: "first" }];
    assert.deepEqual(mergeAnnotations([notes[0]], shown).map((n) => n.id), ["ann-1", "ann-9"]);

    const card = read("client/components/MessageCard.svelte");
    assert.match(card, /onMount\(async \(\) => \{\s*const saved = annotationsFor\(await loadAnnotations\(runId\), round, message\.agentId\);/);
    assert.equal((card.match(/forgetAnnotations\(runId\);/g) || []).length, 2);
  });
});

describe("The agent memory box", () => {
  const before = { id: "a", memory: "old", memoryVersion: "v1" };
  const after = { id: "a", memory: "old\nnew line", memoryVersion: "v2" };

  it("shows what a run added when there are no unsaved edits", async () => {
    const { openMemoryBox, refreshMemoryBox } = await import("../client/lib/agentMemory.js");
    const box = openMemoryBox(before);
    assert.deepEqual(refreshMemoryBox(box, after), { text: "old\nnew line", loadedText: "old\nnew line", version: "v2" });
    // An edit stays, with the version it was made from, so the server refuses to save over the new lines.
    const edited = { ...box, text: "old\nmy edit" };
    assert.equal(refreshMemoryBox(edited, after), edited);
    assert.equal(refreshMemoryBox(box, before), box);
    assert.equal(refreshMemoryBox(box, undefined), box);
  });

  it("both pages send the version and fetch the memory again when a run ends", async () => {
    assert.match(read("client/components/AgentPanel.svelte"), /api\.saveAgentMemory\(agentId, memory, box\.version\)/);
    assert.equal((read("client/lib/sse.js").match(/^    refreshAgents\(\);/gm) || []).length, 3);
    const app = read("public/app.js");
    assert.match(pageFunction(app, "onSaveMemory"), /version: state\.memoryVersion/);
    assert.equal((pageFunction(app, "connectSSE").match(/refreshAgentMemory\(\);/g) || []).length, 3);
  });

  it("the plain page keeps an unsaved edit and otherwise shows the new text", async () => {
    const app = read("public/app.js");
    const els = { memoryEditor: { value: "" }, agentSelect: { value: "a" } };
    const state = {};
    const page = new Function("els", "state", "fetchJson",
      `${pageFunction(app, "openAgentMemory")}\n${pageFunction(app, "refreshAgentMemory")}\nreturn { openAgentMemory, refreshAgentMemory };`
    )(els, state, async () => ({ agents: [after] }));
    page.openAgentMemory(before);
    els.memoryEditor.value = "my edit";
    await page.refreshAgentMemory();
    assert.equal(els.memoryEditor.value, "my edit");
    assert.equal(state.memoryVersion, "v1");
    page.openAgentMemory(before);
    await page.refreshAgentMemory();
    assert.equal(els.memoryEditor.value, after.memory);
    assert.equal(state.memoryVersion, "v2");
  });
});

describe("Branching on the page", () => {
  it("the view, Cancel and a reload follow the new run", () => {
    const card = read("client/components/RoundCard.svelte");
    for (const line of ["rememberMyRun(response.runId);", "$currentRun = null;", "$activeRunId = response.runId;", "showSavedPart(response.runId);"]) {
      assert.ok(card.includes(line), line);
    }
    const plain = pageFunction(read("public/app.js"), "onBranchFromRound");
    for (const line of ["rememberMyRun(newRunId);", "state.currentRun = null;", "setFormLocked(true);", "showSavedPartOfRun(saved.run);"]) {
      assert.ok(plain.includes(line), line);
    }
  });
});

describe("The session history on both pages", () => {
  // A server with these runs, newest first.
  const serverWith = (count, asked) => async (page, limit, q = "") => {
    asked.push([page, limit, q]);
    const all = Array.from({ length: count }, (_, i) => ({ id: `run-${count - i}`, title: `Run ${count - i}`, status: "completed" })).filter((r) => r.title.includes(q));
    return { runs: all.slice((page - 1) * limit, page * limit), total: all.length };
  };

  it("the built page can load every run, a step at a time", async () => {
    const { fetchRuns, HISTORY_STEP } = await import("../client/lib/history.js");
    const asked = [];
    const getRuns = serverWith(460, asked);
    let list = await fetchRuns(HISTORY_STEP, "", getRuns);
    assert.deepEqual([list.runs.length, list.total], [50, 460]);
    list = await fetchRuns(100, "", getRuns);
    assert.equal(list.runs.length, 100);
    asked.length = 0;
    list = await fetchRuns(500, "", getRuns);
    assert.equal(list.runs.length, 460);
    assert.deepEqual(asked.map(([page, limit]) => [page, limit]), [[1, 200], [2, 200], [3, 200]]);
    assert.deepEqual((await fetchRuns(50, "Run 46", getRuns)).runs.map((r) => r.id), ["run-460", "run-46"]);
    assert.deepEqual(await fetchRuns(50, "", serverWith(0, [])), { runs: [], total: 0 });
  });

  it("every part of the built page that reloads the history keeps the filter and the older runs", () => {
    for (const file of ["client/App.svelte", "client/lib/sse.js", "client/components/RoundCard.svelte", "client/components/HistoryList.svelte"]) {
      assert.match(read(file), /loadHistory\(/, file);
      assert.doesNotMatch(read(file), /api\.getRuns\(/, file);
    }
    assert.match(read("client/components/HistoryList.svelte"), /\$historyRuns\.length < \$historyTotal/);
  });

  it("the plain page asks the server for the filter and offers the older runs", async () => {
    const app = read("public/app.js");
    const asked = [];
    const getRuns = serverWith(120, asked);
    const node = () => ({ children: [], textContent: "", setAttribute() {}, addEventListener(name, fn) { this[name] = fn; }, appendChild(c) { this.children.push(c); } });
    const els = { historyList: { ...node(), set innerHTML(_v) { this.children = []; } }, historySearch: { value: "" } };
    // init() loads the history at once, so what it uses must be set above that call.
    const vars = app.slice(app.indexOf("let _historyRuns = [];"), app.indexOf("\ninit();\n"));
    assert.match(vars, /const HISTORY_STEP = 50;/);
    const at = app.indexOf("async function loadHistory(");
    const page = new Function("els", "state", "document", "escapeHtml", "fetchJson", "showToast", "setTimeout", "clearTimeout",
      `${vars}${app.slice(at, app.indexOf("async function loadAgents()", at))}\nreturn { loadHistory, onHistorySearch };`
    )(els, {}, { createElement: node }, String, (url) => {
      const q = new URL(url, "http://x").searchParams;
      return getRuns(Number(q.get("page")), Number(q.get("limit")), q.get("q"));
    }, assert.fail, (fn) => { fn(); }, () => {});
    const rows = () => els.historyList.children.filter((c) => c.className === "history-item").length;
    const last = () => els.historyList.children.at(-1);

    await page.loadHistory();
    assert.equal(rows(), 50);
    assert.equal(last().textContent, "Showing the newest 50 of 120 runs. ");
    last().children[0].click();
    await new Promise((r) => setImmediate(r));
    assert.equal(rows(), 100);
    await page.loadHistory(); // a run ended: as many as before
    assert.equal(rows(), 100);

    els.historySearch.value = " Run 7 ";
    page.onHistorySearch();
    await new Promise((r) => setImmediate(r));
    assert.equal(asked.at(-1)[2], "Run 7");
    assert.equal(rows(), 11); // 7 and 70 to 79
    els.historySearch.value = "nothing";
    page.onHistorySearch();
    await new Promise((r) => setImmediate(r));
    assert.equal(last().textContent, 'No saved run has "nothing" in its title, topic or ID.');
  });
});

describe("What the pages offer on a round", () => {
  it("no Branch on the last round, and the user's guidance is shown", () => {
    const card = read("client/components/RoundCard.svelte");
    assert.match(card, /\{#if !isLast\}\s*<button class="branch-btn"/);
    assert.match(card, /User guidance: \{round\.userInput\}/);
    assert.match(read("client/components/DiscussionRun.svelte"), /isLast=\{Boolean\(run\?\.rounds\) && round\.round >= run\.rounds\}/);

    const app = read("public/app.js");
    const wire = new Function("state", "onBranchFromRound", `${pageFunction(app, "wireBranchBtn")}\nreturn wireBranchBtn;`)({}, () => {});
    const button = () => ({ removed: false, remove() { this.removed = true; }, addEventListener() {} });
    const [middle, end] = [button(), button()];
    wire({ querySelector: () => middle }, "run-1", 1, false);
    wire({ querySelector: () => end }, "run-1", 2, true);
    assert.deepEqual([middle.removed, end.removed], [false, true]);
    assert.equal((app.match(/showGuidance\(card, /g) || []).length, 2);
  });

  it("no cost figure, and no request, for a number of rounds a discussion cannot have", async () => {
    const app = read("public/app.js");
    const asked = [];
    const classes = new Set();
    const els = { topicInput: { value: "Batteries" }, roundsInput: { value: "44444444444444" }, estimatedCost: {}, costEstimate: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } } };
    const update = new Function("els", "fetchJson", "formatCost", `let _estimateAsked = 0;\n${pageFunction(app, "updateCostEstimate")}\nreturn updateCostEstimate;`)(
      els, async (url) => { asked.push(url); return { estimate: { estimatedCost: 0.5 } }; }, String);
    await update();
    assert.deepEqual(asked, []);
    assert.ok(classes.has("hidden"));
    els.roundsInput.value = "4";
    await update();
    assert.equal(asked.length, 1);
    assert.ok(!classes.has("hidden"));
    assert.match(read("client/components/DiscussionForm.svelte"), /!Number\.isInteger\(rounds\) \|\| rounds < 2 \|\| rounds > 8\) \{ estimatedCost = ""; return; \}/);
  });
});
