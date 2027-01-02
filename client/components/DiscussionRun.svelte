<script>
  import { currentRun, activeRunId, sseRounds, sseFinalReport, liveTokens, liveModelUsage, liveTitle, currentModel, sseResearchSources } from "../stores.js";
  import { clientRunCost, clientUnpricedModels, runCostLabel } from "../lib/costs.js";
  import { describeCutOffs, researchFailedMessage } from "../lib/utils.js";
  import { api } from "../lib/api.js";
  import { addToast } from "../lib/toastManager.js";
  import RoundCard from "./RoundCard.svelte";
  import UserInput from "./UserInput.svelte";
  import FinalReport from "./FinalReport.svelte";
  import EvaluationPanel from "./EvaluationPanel.svelte";
  import ResearchSources from "./ResearchSources.svelte";

  $: run = $currentRun;
  $: rounds = run?.roundMessages || ($activeRunId ? $sseRounds : []);
  $: finalText = run?.finalReport || $sseFinalReport;
  $: tokenUsage = run?.metadata?.tokenUsage || $liveTokens;
  $: model = run?.metadata?.model || $currentModel;
  // During a run, the calls served by an agent's own model come in liveModelUsage.
  $: modelUsage = run ? run.metadata?.modelUsage : $liveModelUsage;
  $: costLabel = runCostLabel(clientRunCost(model, tokenUsage, modelUsage), clientUnpricedModels(model, tokenUsage, modelUsage));
  $: hasTokens = tokenUsage.total_tokens > 0;
  $: runId = run?.id || $activeRunId;
  $: evalMetrics = run?.metadata?.evaluationMetrics;
  $: evalGraph = run?.metadata?.argumentGraph;
  $: hasReport = Boolean(finalText);
  // Replies that stopped before they were finished, with the reason for each.
  $: cutOffs = run?.metadata?.cutOffs || [];
  $: researchSources = run?._researchSources || ($activeRunId ? $sseResearchSources : []);

  async function copyReport() {
    if (!finalText) return;
    await navigator.clipboard.writeText(finalText);
    addToast("Final report copied.");
  }

  function exportMd() {
    if (!run?.id) return;
    window.open(api.exportMdUrl(run.id), "_blank");
  }

  function exportHtml() {
    if (!run?.id) return;
    window.open(api.exportHtmlUrl(run.id), "_blank");
  }
</script>

<div class="panel-header-row">
  <h2>Discussion Run</h2>
  <div class="actions">
    <button disabled={!hasReport} on:click={copyReport}>Copy Final Report</button>
    <button disabled={!hasReport} on:click={exportMd}>Export .md</button>
    <button disabled={!hasReport} on:click={exportHtml}>Export .html</button>
  </div>
</div>

{#if run}
  <div class="run-meta">
    <strong>{run.title || run.topic}</strong><br />
    <span>{run.id}</span><br />
    <span>Rounds: {run.rounds || 0} | Status: {run.metadata ? run.metadata.status : "unknown"}
      {#if researchSources.length > 0}
        <span class="research-badge">{researchSources.length} sources</span>
      {/if}
    </span>
    {#if run.metadata?.status === "failed"}
      <div class="run-error" role="alert">This run failed: {run.metadata.error || "no reason was recorded."}</div>
    {/if}
    {#if run.metadata?.researchError}
      <div class="run-cut-off" role="status">{researchFailedMessage(run.metadata.researchError)}</div>
    {/if}
    {#if cutOffs.length > 0}
      <div class="run-cut-off" role="status">This run is not complete. {describeCutOffs(cutOffs)}</div>
    {/if}
  </div>
{:else if $activeRunId}
  <div class="run-meta">
    <strong>{$liveTitle || "Running..."}</strong><br />
    <span>{$activeRunId}</span>{#if $liveTitle}<br /><span>Status: running</span>{/if}
  </div>
{:else}
  <div class="run-meta empty">Start or load a session to view discussion rounds.</div>
{/if}

{#if hasTokens}
  <div class="token-summary">
    Tokens: <strong>{tokenUsage.total_tokens.toLocaleString()}</strong> total
    ({tokenUsage.input_tokens.toLocaleString()} in / {tokenUsage.output_tokens.toLocaleString()} out)
    {#if costLabel}
      <span> | Cost: {costLabel}</span>
    {/if}
  </div>
{/if}

<ResearchSources sources={researchSources} />

<div class="rounds" aria-label="Discussion rounds">
  {#each rounds as round (round.round)}
    <RoundCard {round} {runId} isLast={Boolean(run?.rounds) && round.round >= run.rounds} />
  {/each}
</div>

<UserInput />

{#if finalText}
  <FinalReport report={finalText} />
{/if}

{#if evalMetrics}
  <EvaluationPanel metrics={evalMetrics} graph={evalGraph} />
{/if}
