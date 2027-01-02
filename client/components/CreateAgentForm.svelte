<script>
  import { agents } from "../stores.js";
  import { api } from "../lib/api.js";
  import { addToast } from "../lib/toastManager.js";

  let name = "";
  let purpose = "";
  let identity = "";
  let system = "";
  let model = "";

  async function onSubmit() {
    if (!name.trim() || !system.trim()) {
      addToast("Agent name and system prompt are required.", "error");
      return;
    }
    try {
      await api.createAgent({
        name: name.trim(),
        purpose: purpose.trim(),
        identity,
        system,
        model: model.trim() || undefined
      });
      const data = await api.getAgents();
      $agents = data.agents || [];
      name = ""; purpose = ""; identity = ""; system = ""; model = "";
      addToast("Agent created.");
    } catch (error) {
      addToast(error.message || "Failed to create agent.", "error");
    }
  }
</script>

<h2>Create Agent</h2>
<p class="stages-hint">A new agent joins every discussion from then on, in every round before the final report. Its replies are billed like the others'. To stop that, delete it under Agent Memory.</p>
<form on:submit|preventDefault={onSubmit} aria-label="Create custom agent">
  <label for="newAgentName">Agent Name</label>
  <input id="newAgentName" type="text" bind:value={name} placeholder="e.g., Ethics Reviewer" required />
  <label for="newAgentPurpose">Purpose</label>
  <input id="newAgentPurpose" type="text" bind:value={purpose} placeholder="One-line description" />
  <label for="newAgentIdentity">Identity</label>
  <textarea id="newAgentIdentity" rows="3" bind:value={identity} placeholder="# Agent Name&#10;&#10;Role description..."></textarea>
  <label for="newAgentSystem">System Prompt</label>
  <textarea id="newAgentSystem" rows="5" bind:value={system} placeholder="You are the... Responsibilities:..." required></textarea>
  <label for="newAgentModel">Model (optional)</label>
  <input id="newAgentModel" type="text" bind:value={model} placeholder="Default model" />
  <button type="submit">Create Agent</button>
</form>
