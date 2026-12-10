<script>
  import { renderMarkdown } from "../lib/markdown.mjs";

  export let report;

  $: html = renderMarkdown(report || "");
</script>

<article class="final-report" aria-label="Final report">
  {@html html}
</article>
