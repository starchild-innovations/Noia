<script>
  import { agents, selectedAgentId, statusText } from "../stores.js";
  import { api } from "../lib/api.js";
  import { addToast } from "../lib/toastManager.js";
  import { openMemoryBox, refreshMemoryBox } from "../lib/agentMemory.js";
  import AgentInsights from "./AgentInsights.svelte";
  import CreateAgentForm from "./CreateAgentForm.svelte";

  let box = openMemoryBox(null);
  let modelOverride = "";

  $: selectedAgent = $agents.find((a) => a.id === $selectedAgentId);
  $: if ($agents.length && !$selectedAgentId) {
    $selectedAgentId = $agents[0].id;
  }

  async function onAgentChange() {
    const agent = $agents.find((a) => a.id === $selectedAgentId);
    box = openMemoryBox(agent);
    try {
      const data = await api.getAgentConfig($selectedAgentId);
      modelOverride = (data.agent?.config?.model) || "";
    } catch {
      modelOverride = "";
    }
  }

  // Trigger on agent change
  $: if ($selectedAgentId) onAgentChange();

  // The list was fetched again (a discussion ended): show what it added.
  function onAgentsRefreshed(list) {
    box = refreshMemoryBox(box, list.find((a) => a.id === $selectedAgentId));
  }
  $: onAgentsRefreshed($agents);

  async function loadCurrentMemory() {
    const data = await api.getAgents();
    $agents = data.agents || [];
    box = openMemoryBox($agents.find((a) => a.id === $selectedAgentId));
  }

  async function saveMemory() {
    if (!$selectedAgentId) return;
    const agentId = $selectedAgentId;
    const memory = box.text;
    $statusText = "Saving Memory";
    try {
      const saved = await api.saveAgentMemory(agentId, memory, box.version);
      if ($selectedAgentId === agentId) box = { ...box, loadedText: memory, version: saved.version };
      agents.update((list) => list.map((a) =>
        a.id === agentId ? { ...a, memory, memoryVersion: saved.version } : a
      ));
      addToast("Memory saved.");
    } catch (error) {
      addToast(error.message || "Memory update failed.", "error");
      if (error.status === 409 && confirm("This agent's memory has changed since you opened it, so your edit was not saved.\n\nOK loads the current memory and drops your edit. Cancel keeps your text in the box, so you can copy it first.")) {
        try { await loadCurrentMemory(); } catch { addToast("Could not load the current memory.", "error"); }
      }
    } finally {
      $statusText = "Idle";
    }
  }

  async function saveConfig() {
    if (!$selectedAgentId) return;
    try {
      await api.saveAgentConfig($selectedAgentId, modelOverride.trim());
      addToast("Agent model saved.");
    } catch (error) {
      addToast(error.message || "Config update failed.", "error");
    }
  }

  const BUILT_IN = ["research-synthesizer", "skeptical-reviewer", "innovation-strategist", "coordinator"];

  async function deleteAgent() {
    const agent = selectedAgent;
    if (!agent) return;
    try {
      // An agent in use would be missing from the rest of that discussion.
      const { activeRunIds } = await api.getActiveRuns();
      if (activeRunIds.length > 0) {
        addToast("A discussion is running. Delete the agent when it has ended.", "error");
        return;
      }
      if (!confirm(`Delete the agent "${agent.name}" with its memory and snapshots? This cannot be undone. Discussions it took part in keep its replies.`)) return;
      await api.deleteAgent(agent.id);
      const data = await api.getAgents();
      $agents = data.agents || [];
      $selectedAgentId = $agents[0]?.id || "";
      addToast(`${agent.name} deleted.`);
    } catch (error) {
      addToast(error.message || "The agent could not be deleted.", "error");
    }
  }
</script>

<h2>Agent Memory</h2>
<label for="memoryAgent">Agent</label>
<select id="memoryAgent" bind:value={$selectedAgentId}>
  {#each $agents as agent (agent.id)}
    <option value={agent.id}>{agent.name}</option>
  {/each}
</select>
<textarea rows="12" bind:value={box.text} aria-label="Agent memory"></textarea>
<button class="btn-primary" on:click={saveMemory}>Save Memory</button>

{#if $selectedAgentId}
  <AgentInsights agentId={$selectedAgentId} />
{/if}

<label for="agentModelOverride">Model Override (blank = default)</label>
<input id="agentModelOverride" type="text" bind:value={modelOverride} placeholder="e.g., gpt-6-luna" />
<button class="btn-primary" on:click={saveConfig}>Save Model</button>
{#if selectedAgent && !BUILT_IN.includes(selectedAgent.id)}
  <button type="button" on:click={deleteAgent}>Delete {selectedAgent.name}</button>
{/if}

<hr />

<CreateAgentForm />
