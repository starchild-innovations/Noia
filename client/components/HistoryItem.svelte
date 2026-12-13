<script>
  import { createEventDispatcher } from "svelte";

  export let run;
  export let compareRunId = null;

  const dispatch = createEventDispatcher();
</script>

<!-- A history row opens on click or Enter and holds its own Delete and Compare
     buttons, so it stays a focusable list item rather than a button around buttons. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex a11y_no_noninteractive_element_interactions -->
<div class="history-item" role="listitem" on:click={() => dispatch("load")}
  on:keydown={(e) => e.key === 'Enter' && dispatch("load")} tabindex="0">
  <h4>{run.title || run.topic}</h4>
  <p>{run.id} | {run.status} | {new Date(run.createdAt).toLocaleString()}</p>
  {#if run.branchedFrom}
    <span class="branch-indicator">branched from round {run.branchedFrom.round}</span>
  {/if}
  {#if run.researchSourceCount}
    <span class="research-indicator">{run.researchSourceCount} sources</span>
  {/if}
  {#if run.cutOffCount}
    <span class="cut-off-badge">{run.cutOffCount} cut off</span>
  {/if}
  <button type="button" class="delete-run-btn" on:click|stopPropagation={() => dispatch("delete")}>Delete</button>
  <button type="button" class="compare-run-btn" on:click|stopPropagation={() => dispatch("compare")}>
    {compareRunId && compareRunId !== run.id ? "Compare" : "Select"}
  </button>
</div>
