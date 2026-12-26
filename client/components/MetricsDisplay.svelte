<script>
  import { measuredScore } from "../lib/utils.js";

  export let metrics;

  $: items = [
    { label: "Consensus", value: measuredScore(metrics, "consensusScore"), pct: true },
    { label: "Evidence Density", value: measuredScore(metrics, "evidenceDensity"), pct: true },
    { label: "Claim Diversity", value: measuredScore(metrics, "claimDiversity"), pct: true },
    { label: "Convergence", value: measuredScore(metrics, "convergenceRate"), pct: true },
    { label: "Total Claims", value: metrics.totalClaims, pct: false },
    { label: "Total Edges", value: metrics.totalEdges, pct: false }
  ];
</script>

<div class="metrics-grid">
  {#each items as item}
    <div class="metric-card">
      <div class="metric-label">{item.label}</div>
      {#if item.value == null}
        <div class="metric-value unmeasured">not measured</div>
      {:else}
        <div class="metric-value">{item.pct ? Math.round(item.value * 100) + "%" : item.value}</div>
      {/if}
      {#if item.pct && item.value != null}
        <div class="metric-bar">
          <div class="metric-bar-fill" style="width:{Math.round(item.value * 100)}%"></div>
        </div>
      {/if}
    </div>
  {/each}
  {#each metrics.notes || [] as note}
    <p class="metric-note">{note}</p>
  {/each}
</div>
