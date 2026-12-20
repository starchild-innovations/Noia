<script>
  import { onMount } from "svelte";
  import { api } from "./lib/api.js";
  import { connectSSE } from "./lib/sse.js";
  import { agents, historyRuns, templates, activeRunId, statusText, sseRounds, liveTokens, liveModelUsage, liveTitle, currentModel } from "./stores.js";
  import { runToReattach, mergeFinishedRounds } from "./lib/runSession.js";
  import { usageTotals } from "./lib/costs.js";

  import TopBar from "./components/TopBar.svelte";
  import Toast from "./components/Toast.svelte";
  import DiscussionForm from "./components/DiscussionForm.svelte";
  import DiscussionRun from "./components/DiscussionRun.svelte";
  import HistoryList from "./components/HistoryList.svelte";
  import AgentPanel from "./components/AgentPanel.svelte";
  import RunComparison from "./components/RunComparison.svelte";
  import UsageDashboard from "./components/UsageDashboard.svelte";

  let showUsage = false;

  onMount(async () => {
    $statusText = "Loading";
    try {
      const [runsData, agentsData, templatesData] = await Promise.all([
        api.getRuns(),
        api.getAgents(),
        api.getTemplates()
      ]);
      $historyRuns = runsData.runs || [];
      $agents = agentsData.agents || [];
      $templates = templatesData.templates || [];
    } catch {
      // Initial load failed — app still usable
    }

    // Reconnect to the run this tab started, if the page was refreshed while it
    // was still running. Another user's run on the same server is left alone.
    let reconnected = false;
    try {
      const active = await api.getActiveRuns();
      const runId = runToReattach(active.activeRunIds);
      if (runId) {
        $activeRunId = runId;
        connectSSE(runId);
        reconnected = true;
        // The stream only carries what happens from now on: show what the run
        // has already saved (its title, finished rounds and tokens so far).
        try {
          const saved = (await api.getRun(runId)).run;
          if (saved && $activeRunId === runId) {
            $sseRounds = mergeFinishedRounds(saved.roundMessages, $sseRounds);
            $liveTitle = saved.title || saved.topic || "";
            if (!$currentModel) $currentModel = saved.metadata?.model || "";
            // A reply that came in meanwhile brought newer totals: keep those.
            if (!($liveTokens.total_tokens > 0) && saved.metadata?.tokenUsage) {
              $liveTokens = usageTotals(saved.metadata.tokenUsage);
              $liveModelUsage = saved.metadata.modelUsage || {};
            }
          }
        } catch {
          // The rounds still to come are shown as they arrive
        }
      }
    } catch {
      // No active runs
    }

    $statusText = reconnected ? "Running" : "Idle";
  });
</script>

<TopBar on:toggle-usage={() => showUsage = !showUsage} />
<Toast />

<main class="layout">
  <section class="panel control-panel" aria-label="Discussion controls">
    <DiscussionForm />
  </section>

  <section class="panel run-panel" aria-label="Discussion output">
    <DiscussionRun />
  </section>

  <section class="panel side-panel" aria-label="History and agent settings">
    <HistoryList />
    <hr />
    <AgentPanel />
  </section>
</main>

<RunComparison />

{#if showUsage}
  <UsageDashboard onClose={() => showUsage = false} />
{/if}
