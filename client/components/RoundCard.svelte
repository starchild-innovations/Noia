<script>
  import { activeRunId, currentRun, currentModel, liveTokens, liveModelUsage, liveTitle, statusText } from "../stores.js";
  import { rememberMyRun } from "../lib/runSession.js";
  import { api } from "../lib/api.js";
  import { loadHistory } from "../lib/history.js";
  import { connectSSE, showSavedPart } from "../lib/sse.js";
  import { addToast } from "../lib/toastManager.js";
  import MessageCard from "./MessageCard.svelte";

  export let round;
  export let runId;
  // Nothing follows the last round, so there is nothing to branch into.
  export let isLast = false;

  async function branch() {
    if ($activeRunId) { addToast("Cannot branch while a discussion is running.", "error"); return; }
    if (!confirm(`Branch from round ${round.round}? This creates a new discussion continuing from that point.`)) return;
    try {
      const response = await api.branchRun(runId, round.round);
      // As starting a discussion does: the view, Cancel and a reload follow the
      // new run, not the one it was branched from.
      rememberMyRun(response.runId);
      $liveTokens = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
      $liveModelUsage = {};
      $liveTitle = "";
      $currentModel = "";
      $activeRunId = response.runId;
      $currentRun = null;
      $statusText = "Running";
      connectSSE(response.runId);
      showSavedPart(response.runId);
      addToast(`Branched from round ${round.round}. New run started.`);
      await loadHistory();
    } catch (error) {
      addToast(error.message || "Branch failed.", "error");
    }
  }
</script>

<section class="round-card">
  <header>
    <h3>Round {round.round}: {round.stage}</h3>
    {#if !isLast}
      <button class="branch-btn" type="button" title="Branch from this round"
        on:click={branch} disabled={!!$activeRunId}>Branch</button>
    {/if}
    {#if round.coordinatorPrompt}
      <p class="coordinator-line">Coordinator: {round.coordinatorPrompt}</p>
    {/if}
    {#if round.userInput}
      <p class="user-guidance">User guidance: {round.userInput}</p>
    {/if}
  </header>
  <div class="messages">
    {#each round.messages || [] as message (message.agentId + '-' + (message.timestamp || ''))}
      <MessageCard {message} {runId} round={round.round} />
    {:else}
      <p>No agent messages in this stage.</p>
    {/each}
  </div>
</section>
