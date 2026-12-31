// The Session History list: the newest runs, or those that match the filter. The
// server searches every saved run, so the filter is not limited to the ones shown.
import { get } from "svelte/store";
import { historyRuns, historyTotal, historyQuery } from "../stores.js";
import { api } from "./api.js";

export const HISTORY_STEP = 50;
const MOST_PER_REQUEST = 200; // the server's own limit

let latest = 0;

// The newest `count` runs that match, and how many match in all.
export async function fetchRuns(count, query = "", getRuns = api.getRuns) {
  const size = Math.min(Math.max(count, HISTORY_STEP), MOST_PER_REQUEST);
  const byId = new Map(); // a run started meanwhile moves the pages: show each run once
  let total = 0;
  for (let page = 1; ; page += 1) {
    const data = await getRuns(page, size, query);
    const runs = data.runs || [];
    total = data.total || 0;
    for (const run of runs) byId.set(run.id, run);
    if (runs.length === 0 || page * size >= Math.min(count, total)) break;
  }
  return { runs: [...byId.values()].slice(0, count), total };
}

// Loads the list again with as many runs as it shows now, or with `count`.
export async function loadHistory(count = Math.max(HISTORY_STEP, get(historyRuns).length)) {
  const mine = ++latest;
  const { runs, total } = await fetchRuns(count, get(historyQuery));
  if (mine !== latest) return; // a later request (more typing) decides
  historyRuns.set(runs);
  historyTotal.set(total);
}
