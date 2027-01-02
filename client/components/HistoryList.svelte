<script>
  import { historyRuns, historyTotal, historyQuery, currentRun, statusText, compareRunId, compareData } from "../stores.js";
  import { api } from "../lib/api.js";
  import { HISTORY_STEP, loadHistory } from "../lib/history.js";
  import { addToast } from "../lib/toastManager.js";
  import HistoryItem from "./HistoryItem.svelte";

  let searchQuery = "";
  let searchTimer;

  async function showRuns(count) {
    try {
      await loadHistory(count);
    } catch (error) {
      addToast(error.message || "Could not load the session history.", "error");
    }
  }

  // The server searches every saved run, once the typing pauses.
  function onSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      $historyQuery = searchQuery.trim();
      showRuns(HISTORY_STEP);
    }, 250);
  }

  async function loadRun(runId) {
    $statusText = "Loading Run";
    try {
      const data = await api.getRun(runId);
      $currentRun = data.run;
    } catch (error) {
      addToast(error.message || "Could not load run.", "error");
    } finally {
      $statusText = "Idle";
    }
  }

  async function deleteRun(runId) {
    const run = $historyRuns.find((r) => r.id === runId);
    if (!confirm(`Delete "${run?.title || run?.topic || runId}"?\n\nWhat this discussion added to the agents' memory stays, and later discussions can use it. You can edit it under Agent Memory.`)) return;
    try {
      await api.deleteRun(runId);
      addToast("Run deleted.");
      await loadHistory();
    } catch (error) {
      addToast(error.message || "Delete failed.", "error");
    }
  }

  async function onCompare(runId) {
    if (!$compareRunId) {
      $compareRunId = runId;
      addToast("Run selected. Click 'Compare' on another run.");
      return;
    }
    if ($compareRunId === runId) {
      $compareRunId = null;
      return;
    }
    try {
      $statusText = "Comparing...";
      const data = await api.compareRuns($compareRunId, runId);
      $compareData = data;
      $compareRunId = null;
    } catch (error) {
      addToast(error.message || "Comparison failed.", "error");
    } finally {
      $statusText = "Idle";
    }
  }
</script>

<h2>Session History</h2>
<input type="search" class="history-search" placeholder="Filter runs..." bind:value={searchQuery} on:input={onSearch}
  aria-label="Filter session history" />
<div class="history-list" role="list">
  {#each $historyRuns as run (run.id)}
    <HistoryItem {run} compareRunId={$compareRunId}
      on:load={() => loadRun(run.id)}
      on:delete={() => deleteRun(run.id)}
      on:compare={() => onCompare(run.id)} />
  {:else}
    <p>{$historyQuery ? `No saved run has "${$historyQuery}" in its title, topic or ID.` : "No saved runs yet."}</p>
  {/each}
</div>
{#if $historyRuns.length < $historyTotal}
  <p class="history-more">
    Showing the newest {$historyRuns.length} of {$historyTotal}{$historyQuery ? " matching" : ""} runs.
    <button type="button" on:click={() => showRuns($historyRuns.length + HISTORY_STEP)}>Show older runs</button>
  </p>
{/if}
