const { getScientistAgentIds, getAgent } = require("../agents/registry");
const { logger } = require("../utils/logger");
const {
  composeScientistPrompt,
  composeCoordinatorFinalPrompt
} = require("../agents/promptComposer");
const {
  ensureAgentResponseStructure,
  ensureFinalReportStructure
} = require("../services/outputValidator");
const {
  isMedicalTopic,
  safetySystemAddendum,
  ensureMedicalDisclaimer
} = require("../services/safety");
const { createLLMServiceForProvider } = require("../services/llmFactory");
const { sleepUnlessCancelled } = require("../services/cancellation");
const { setPaused } = require("./runManager");
const { indexAgentMemory, recallMemory } = require("../services/memoryIndex");
const { cleanSources, mergeSources } = require("../utils/sources");
const { markCutOff, cutOffReplies } = require("../utils/cutOff");
const { LONG_PROMPT_TOKENS } = require("../services/costCalculator");

// What the page sends when Skip is pressed on a pause: not guidance.
const SKIPPED_INPUT = "(No additional user input)";

// Hands the run's cancel signal to every model call a service makes, so a
// cancelled run stops the request in flight instead of waiting for it.
function bindCancelSignal(service, signal) {
  if (!signal || !service) return service;
  return {
    generate: (args) => service.generate({ ...args, signal }),
    generateStream: typeof service.generateStream === "function"
      ? (args) => service.generateStream({ ...args, signal })
      : undefined
  };
}

class DiscussionOrchestrator {
  constructor({ store, openaiService, researchService, defaultModel, fullConfig, embeddingService, memoryPruner, documentService }) {
    this.store = store;
    this.openaiService = openaiService;
    this.researchService = researchService || null;
    this.defaultModel = defaultModel;
    this.fullConfig = fullConfig || null;
    this.embeddingService = embeddingService || null;
    this.memoryPruner = memoryPruner || null;
    this.documentService = documentService || null;
    this.agentRetries = fullConfig?.agentRetries ?? 1;
    this.agentRetryDelayMs = fullConfig?.agentRetryDelayMs ?? 2000;
  }

  async runDiscussion({ topic, title, rounds, settings = {}, stages = null, emitter = null, existingRun = null, checkCancelled = null, waitForInput = null, startRound = 1, signal = null }) {
    const medicalTopic = isMedicalTopic(topic);
    const isCancelled = () => Boolean((checkCancelled && checkCancelled()) || (signal && signal.aborted));
    const llm = bindCancelSignal(this.openaiService, signal);
    const effectiveSettings = {
      model: settings.model || this.defaultModel,
      temperature: Number.isFinite(settings.temperature) ? settings.temperature : undefined,
      maxOutputTokens: Number.isFinite(settings.maxOutputTokens) ? settings.maxOutputTokens : undefined,
      reasoningEffort: settings.reasoningEffort || undefined
    };

    const run = existingRun || await this.store.createRunRecord({
      topic,
      title,
      rounds,
      settings: effectiveSettings
    });

    run.metadata = {
      status: "running",
      medicalTopic,
      model: effectiveSettings.model,
      tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
    };
    // Replies that stopped before they were finished, listed at the top of the run
    // and its exports. A branch starts with those of the rounds it keeps.
    run.metadata.cutOffs = cutOffReplies(run.roundMessages);
    if (!run.roundSummaries) run.roundSummaries = {};
    const compressionEnabled = settings.contextCompression !== false && rounds > 3;

    await this.store.saveRun(run);

    // A cancelled run ends here: marked cancelled, with what it had so far and
    // the tokens it used. Nothing after this point calls a model or writes memory.
    const endCancelled = async () => {
      run.metadata.status = "cancelled";
      run.metadata.cancelledAt = new Date().toISOString();
      await this.store.saveRun(run);
      if (emitter) emitter.emit("run-cancelled", { runId: run.id });
      return run;
    };

    try {
      // Auto-title: generate a short title if none provided
      if (!run.title || run.title === topic) {
        try {
          const generatedTitle = await this.generateTitle(topic, effectiveSettings, run.metadata.tokenUsage, llm);
          if (generatedTitle) {
            run.title = generatedTitle;
            await this.store.saveRun(run);
            if (emitter) emitter.emit("title-update", { title: generatedTitle });
          }
        } catch (titleError) {
          logger.warn("Auto-title generation failed, continuing without title", { error: titleError.message });
        }
      }

      const agentConfigs = await this.loadAllAgentConfigs();

      // Vector memory: the prompts get the passages related to the topic instead of
      // the whole memory. config.memory stays the full text; recall is never saved.
      if (this.embeddingService && this.embeddingService.isAvailable()) {
        try {
          const topicEmbedding = await this.embeddingService.embed(topic, { signal });
          if (topicEmbedding) {
            for (const [agentId, config] of Object.entries(agentConfigs)) {
              const index = await this.store.loadMemoryEmbeddings(agentId);
              config.recalledMemory = recallMemory({
                embeddingService: this.embeddingService, memory: config.memory, index, topicEmbedding
              });
            }
          }
        } catch (embError) {
          if (!isCancelled()) logger.warn("Vector memory retrieval failed, using full memory", { error: embError.message });
        }
        // Cancelled while the embedding call was waiting: stop before anything else is fetched.
        if (isCancelled()) return await endCancelled();
      }

      // RAG: fetch research context before discussion begins
      let researchContext = "";
      if (this.researchService && this.researchService.isAvailable()) {
        if (emitter) emitter.emit("research-start", { topic });
        // Said on the page: the run goes on, but without the research it was set up to have.
        let researchError = null;
        const results = await this.researchService.search(topic, (reason) => { researchError = reason; });
        if (researchError) run.metadata.researchError = researchError;
        researchContext = this.researchService.formatAsContext(results);
        run._researchContext = researchContext;
        if (results.length > 0) {
          // A branch keeps the pages its earlier rounds cited (those have a round).
          const cited = (run._researchSources || []).filter((s) => s.round);
          run._researchSources = mergeSources(
            cleanSources(results.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet }))), cited);
        }
        if (emitter) emitter.emit("research-complete", { sourceCount: results.length, sources: run._researchSources || [], error: researchError });
      }

      // Inject document context if documentIds provided
      if (this.documentService && settings.documentIds && settings.documentIds.length > 0) {
        try {
          const docContext = await this.documentService.getDocumentContext(settings.documentIds, topic, undefined, { signal });
          if (docContext) {
            run._researchContext = (run._researchContext || "") + "\n\n" + docContext;
          }
        } catch (err) {
          logger.warn("Document context injection failed", { error: err.message });
        }
      }

      for (let round = startRound; round <= rounds; round += 1) {
        if (isCancelled()) return await endCancelled();

        const stage = resolveStage(round, rounds, stages);
        // What the user wrote in the pause before this round. It is saved with the round.
        const userInput = run._userInput || "";

        if (stage === "final-synthesis") {
          if (emitter) emitter.emit("round-start", { round, stage, coordinatorPrompt: "Producing final synthesis...", userInput });
          const finalPrompt = composeCoordinatorFinalPrompt({
            topic,
            discussionText: serializeTranscript(run.roundMessages),
            isMedicalTopic: medicalTopic,
            researchContext: run._researchContext || "",
            userInput
          });

          const coordinatorConfig = agentConfigs.coordinator;
          const coordinatorSystemPrompt = [
            coordinatorConfig.identity,
            coordinatorConfig.system,
            "Coordinator Memory:",
            coordinatorConfig.recalledMemory || coordinatorConfig.memory,
            safetySystemAddendum()
          ].join("\n\n");

          const coordOverride = {
            ...effectiveSettings,
            maxOutputTokens: Math.max(effectiveSettings.maxOutputTokens || 0, 4000),
            ...(coordinatorConfig.config && coordinatorConfig.config.model
              ? { model: coordinatorConfig.config.model }
              : {})
          };

          const useStreaming = settings.streaming !== false;
          const globalWebSearch = settings.webSearch === true;
          const coordTools = globalWebSearch ? buildWebSearchTools(this.fullConfig?.llmProvider) : undefined;

          const onCoordToken = emitter ? (token) => {
            emitter.emit("coordinator-token", { round, token });
          } : undefined;
          const onCoordToolEvent = emitter ? (evt) => {
            emitter.emit("tool-event", { round, agentId: "coordinator", ...evt });
          } : undefined;
          const onCoordRestart = emitter ? () => {
            emitter.emit("stream-restart", { round, agentId: "coordinator" });
          } : undefined;

          let result = useStreaming && typeof llm.generateStream === "function"
            ? await llm.generateStream({
                systemPrompt: coordinatorSystemPrompt,
                userPrompt: finalPrompt,
                override: coordOverride,
                onToken: onCoordToken,
                onToolEvent: onCoordToolEvent,
                onRestart: onCoordRestart,
                tools: coordTools
              })
            : await llm.generate({
                systemPrompt: coordinatorSystemPrompt,
                userPrompt: finalPrompt,
                override: coordOverride,
                tools: coordTools
              });

          accumulateUsage(run.metadata.tokenUsage, result.usage);
          countOtherModelUsage(run.metadata, result.model, result.usage);

          const coordSources = cleanSources(result.sources, { agentId: "coordinator", agentName: "Coordinator", round });
          if (coordSources.length > 0) {
            run._researchSources = mergeSources(run._researchSources, coordSources);
            if (emitter) emitter.emit("tool-event", {
              type: "web_search", status: "sources",
              round, agentId: "coordinator", agentName: "Coordinator",
              sources: coordSources
            });
          }

          const reportCutOff = result.cutOff || null;
          if (reportCutOff) {
            logger.warn("The final report was cut off", { runId: run.id, reason: reportCutOff });
            run.metadata.cutOffs.push({ what: "Final report", reason: reportCutOff });
          }
          let finalReport = ensureFinalReportStructure(markCutOff(result.text, reportCutOff), topic, reportCutOff);
          if (medicalTopic) {
            finalReport = ensureMedicalDisclaimer(finalReport);
          }

          run.roundMessages.push({
            round,
            stage,
            coordinatorPrompt: "Produce final synthesis with the 10 required sections.",
            ...(userInput ? { userInput } : {}),
            messages: []
          });
          run._userInput = "";

          run.finalReport = finalReport;

          await this.store.appendAgentSessionEntry("coordinator", run.id, {
            round,
            stage,
            topic,
            prompt: finalPrompt,
            response: finalReport,
            timestamp: new Date().toISOString()
          });

          await this.store.saveExport(run.id, finalReport);
          await this.store.saveRun(run);
          if (emitter) {
            emitter.emit("final-report", { report: finalReport, cutOff: reportCutOff, tokenUsage: run.metadata.tokenUsage, ...liveCostFields(run.metadata) });
            emitter.emit("round-complete", { round });
          }
          continue;
        }

        const customInstruction = stages && stages[round - 1] ? stages[round - 1].instruction : "";
        const coordinatorPrompt = buildCoordinatorPrompt({ topic, round, rounds, stage, customInstruction });
        if (emitter) emitter.emit("round-start", { round, stage, coordinatorPrompt, userInput });

        const roundRecord = {
          round,
          stage,
          coordinatorPrompt,
          ...(userInput ? { userInput } : {}),
          messages: []
        };

        await this.store.appendAgentSessionEntry("coordinator", run.id, {
          round,
          stage,
          topic,
          prompt: coordinatorPrompt,
          response: "Prompt distributed to scientist agents.",
          timestamp: new Date().toISOString()
        });

        const useStreaming = settings.streaming !== false;
        const globalWebSearch = settings.webSearch === true;

        // Why each agent that failed did, counting the tries it repeated.
        const failureReasons = new Map();

        const agentPromises = getScientistAgentIds().map(async (agentId) => {
          const maxRetries = this.agentRetries;
          const baseDelay = this.agentRetryDelayMs;

          for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
              const config = agentConfigs[agentId];
              const peerContext = collectPeerMessages(run.roundMessages, agentId, compressionEnabled ? (run.roundSummaries || {}) : {});

              const userPrompt = composeScientistPrompt({
                agentId,
                topic,
                roundNumber: round,
                stage,
                peerMessages: peerContext.summary ? undefined : peerContext.recentMessages,
                peerContext: peerContext.summary ? peerContext : undefined,
                researchContext: run._researchContext || "",
                stageInstruction: customInstruction,
                userInput
              });

              const systemPrompt = [
                config.identity,
                config.system,
                "Long-term memory:",
                config.recalledMemory || config.memory,
                safetySystemAddendum()
              ].join("\n\n");

              const agentOverride = config.config && config.config.model
                ? { ...effectiveSettings, model: config.config.model }
                : effectiveSettings;

              const agentProvider = config.config && config.config.provider;
              const service = agentProvider && this.fullConfig
                ? bindCancelSignal(createLLMServiceForProvider(agentProvider, this.fullConfig), signal)
                : llm;

              const agentWebSearch = config.config?.webSearch;
              const useWebSearch = agentWebSearch !== undefined ? agentWebSearch : globalWebSearch;
              const tools = useWebSearch ? buildWebSearchTools(agentProvider || this.fullConfig?.llmProvider) : undefined;

              const onToken = emitter ? (token) => {
                emitter.emit("agent-token", { round, agentId, agentName: getAgent(agentId).name, token });
              } : undefined;
              const onToolEvent = emitter ? (evt) => {
                emitter.emit("tool-event", { round, agentId, ...evt });
              } : undefined;
              const onRestart = emitter ? () => {
                emitter.emit("stream-restart", { round, agentId });
              } : undefined;

              const result = useStreaming && typeof service.generateStream === "function"
                ? await service.generateStream({
                    systemPrompt,
                    userPrompt,
                    override: agentOverride,
                    onToken,
                    onToolEvent,
                    onRestart,
                    tools
                  })
                : await service.generate({
                    systemPrompt,
                    userPrompt,
                    override: agentOverride,
                    tools
                  });

              accumulateUsage(run.metadata.tokenUsage, result.usage);
              countOtherModelUsage(run.metadata, result.model, result.usage);
              const cutOff = result.cutOff || null;
              if (cutOff) logger.warn("An agent's reply was cut off", { agentId, round, reason: cutOff });
              const response = ensureAgentResponseStructure(markCutOff(result.text, cutOff), cutOff);

              const message = {
                agentId,
                agentName: getAgent(agentId).name,
                timestamp: new Date().toISOString(),
                content: response,
                tokenUsage: result.usage || null
              };
              if (cutOff) message.cutOff = cutOff;

              if (emitter) emitter.emit("agent-response", {
                round, agentId, agentName: message.agentName,
                content: response, timestamp: message.timestamp,
                tokenUsage: result.usage || null, cutOff,
                // For the live cost: the model that served this call, and the
                // run's totals so far split by model (a page that reconnects
                // mid-run gets the whole run's figures, not only what it saw).
                ...liveCostFields(run.metadata, result.model || agentOverride.model)
              });

              const sources = cleanSources(result.sources, { agentId, agentName: message.agentName, round });
              if (sources.length > 0) {
                run._researchSources = mergeSources(run._researchSources, sources);
                if (emitter) emitter.emit("tool-event", {
                  type: "web_search", status: "sources",
                  round, agentId, agentName: message.agentName,
                  sources
                });
              }

              await this.store.appendAgentSessionEntry(agentId, run.id, {
                round,
                stage,
                topic,
                coordinatorPrompt,
                prompt: userPrompt,
                response,
                timestamp: message.timestamp
              });

              return message;
            } catch (agentError) {
              // A declined request (refusal) ends the run with its plain message;
              // a placeholder answer would only carry on to more paid calls.
              if (agentError && agentError.noRetry) throw agentError;
              // Cancelled while this agent was failing: stop, do not retry.
              if (isCancelled()) throw agentError;
              const isLast = attempt >= maxRetries;
              const transient = isTransientError(agentError);

              if (transient && !isLast) {
                const delay = baseDelay * Math.pow(2, attempt);
                logger.info("Retrying agent after transient error", {
                  agentId, round, attempt: attempt + 1, delay, error: agentError.message
                });
                if (emitter) emitter.emit("agent-retry", {
                  round, agentId, agentName: getAgent(agentId)?.name || agentId,
                  attempt: attempt + 1, maxRetries, error: agentError.message
                });
                // The new try starts over: drop what this one had streamed.
                if (emitter) emitter.emit("stream-restart", { round, agentId });
                await sleepUnlessCancelled(delay, signal);
                if (isCancelled()) throw agentError; // cancelled during the pause: no further try
                continue;
              }

              logger.warn("Agent failed during round, continuing with fallback", {
                agentId, round, attempt, error: agentError.message
              });
              // Say plainly that this agent did not reply, rather than showing an
              // answer whose every section reads "Not provided."
              // The message counts one call's tries; say when the agent repeated them.
              const reason = attempt > 0
                ? `${String(agentError.message).replace(/\.$/, "")}; all of that was repeated ${attempt} more ${attempt === 1 ? "time" : "times"}`
                : agentError.message;
              failureReasons.set(agentId, reason);
              const fallbackContent = `No reply: this agent could not reach the model (${reason}). It is left out of this round.`;
              const fallback = {
                agentId,
                agentName: getAgent(agentId)?.name || agentId,
                timestamp: new Date().toISOString(),
                content: fallbackContent,
                tokenUsage: null,
                error: agentError.message
              };
              if (emitter) emitter.emit("agent-response", {
                round, agentId, agentName: fallback.agentName,
                content: fallbackContent, timestamp: fallback.timestamp,
                tokenUsage: null, error: agentError.message
              });
              return fallback;
            }
          }
        });

        const messages = await Promise.all(agentPromises);
        if (isCancelled()) return await endCancelled();
        if (messages.length > 0 && messages.every((m) => m && m.error)) {
          // The same reason the agent's own "No reply" line gives, repeats included,
          // so the saved error does not undercount the requests that were sent.
          const reason = failureReasons.get(messages[0].agentId) || messages[0].error;
          throw new Error(`No agent could reach the model in round ${round}: ${reason}`);
        }

        for (const message of messages) {
          roundRecord.messages.push(message);
        }

        run.roundMessages.push(roundRecord);
        run.metadata.cutOffs = cutOffReplies(run.roundMessages);
        await this.store.saveRun(run);
        if (emitter) emitter.emit("round-complete", { round });

        // Context compression: summarize prior rounds to reduce prompt size
        if (compressionEnabled && round >= 2 && summaryWillBeUsed(round, rounds, stages)) {
          try {
            if (emitter) emitter.emit("compression-start", { round });
            const summaryText = await this.generateRoundSummary(run, round, effectiveSettings, llm);
            run.roundSummaries[round] = summaryText;
            await this.store.saveRun(run);
            if (emitter) emitter.emit("compression-complete", { round });
          } catch (compError) {
            logger.warn("Context compression failed, using raw messages", { round, error: compError.message });
          }
        }

        // Interactive pause: wait for user input before next round
        const shouldPause = settings.interactive === true && round < rounds && stage !== "final-synthesis";
        if (shouldPause && waitForInput) {
          if (emitter) emitter.emit("round-paused", { round, nextRound: round + 1 });
          setPaused(run.id, round);

          const answer = await waitForInput();

          if (isCancelled()) return await endCancelled();

          run._userInput = answer && answer !== SKIPPED_INPUT ? answer : "";
          if (emitter) emitter.emit("round-resumed", { round: round + 1, userInput: run._userInput });
        } else {
          run._userInput = "";
        }
      }

      // Cancelled during the last round or the final report: stop before the
      // memory update and the evaluation, which are further model calls.
      if (isCancelled()) return await endCancelled();

      // Agent memory auto-update (opt-out via settings.autoMemory = false)
      if (settings.autoMemory !== false) {
        try {
          if (emitter) emitter.emit("memory-update-start", { runId: run.id });
          const outcome = await this.updateAgentMemories(run, agentConfigs, effectiveSettings, { llm, isCancelled, signal });
          if (isCancelled()) return await endCancelled();
          // Says which memories changed and which did not, with a line for the page.
          if (emitter) emitter.emit("memory-update-complete", { runId: run.id, ...outcome });

          // Auto-prune if memory has grown beyond threshold
          if (this.memoryPruner) {
            const threshold = this.fullConfig?.memoryPrune?.autoThreshold ?? 30;
            for (const agentId of getScientistAgentIds()) {
              if (isCancelled()) break;
              try {
                const shouldPrune = await this.memoryPruner.shouldAutoPrune(agentId, threshold);
                if (shouldPrune) {
                  logger.info("Auto-pruning agent memory", { agentId, threshold });
                  const { maxSections, keepRecent } = this.fullConfig?.memoryPrune || {};
                  await this.memoryPruner.pruneAgentMemory(agentId, { maxSections, keepRecent, signal });
                }
              } catch (pruneErr) {
                logger.warn("Auto-prune failed", { agentId, error: pruneErr.message });
              }
            }
          }
        } catch (memError) {
          logger.warn("Agent memory auto-update failed", { error: memError.message });
        }
      }

      // Post-run evaluation: extract claims, build graph, compute metrics
      try {
        if (emitter) emitter.emit("evaluation-start", { runId: run.id });
        const { extractClaims } = require("../services/claimExtractor");
        const { buildArgumentGraph, computeMetrics } = require("../services/graphBuilder");
        const countUsage = (usage) => accumulateUsage(run.metadata.tokenUsage, usage);
        const notes = [];
        const claims = await extractClaims(run, llm, effectiveSettings, countUsage, isCancelled, notes);
        if (isCancelled()) return await endCancelled();
        const graph = await buildArgumentGraph(claims, llm, effectiveSettings, countUsage, notes);
        if (isCancelled()) return await endCancelled();
        const metrics = { ...computeMetrics(graph, run), notes };
        run.metadata.argumentGraph = graph;
        run.metadata.evaluationMetrics = metrics;
        await this.store.saveRun(run);
        if (emitter) emitter.emit("evaluation-complete", { metrics, graph });
      } catch (evalError) {
        logger.warn("Post-run evaluation failed", { error: evalError.message });
      }

      if (isCancelled()) return await endCancelled();

      run.metadata.status = "completed";
      run.metadata.completedAt = new Date().toISOString();
      await this.store.saveRun(run);
      if (emitter) emitter.emit("run-complete", { runId: run.id, tokenUsage: run.metadata.tokenUsage, ...liveCostFields(run.metadata) });
      return run;
    } catch (error) {
      // A model call stopped by Cancel lands here; that is a cancelled run, not a failed one.
      if (isCancelled()) return await endCancelled();
      run.metadata.status = "failed";
      run.metadata.error = error.message;
      run.metadata.failedAt = new Date().toISOString();
      await this.store.saveRun(run);
      // "run-error", not "error": an "error" event with no listener crashes Node.
      if (emitter) emitter.emit("run-error", { message: error.message });
      error.reportedToEmitter = true;
      throw error;
    }
  }

  async updateAgentMemories(run, agentConfigs, settings, { llm = this.openaiService, isCancelled = () => false, signal = null } = {}) {
    const agentIds = getScientistAgentIds();

    const updated = [];
    const failed = [];

    await Promise.all(agentIds.map(async (agentId) => {
      const agentName = getAgent(agentId)?.name || agentId;
      try {
        const agentMessages = [];
        for (const round of run.roundMessages || []) {
          for (const msg of round.messages || []) {
            // A "no reply" placeholder is not something the agent said.
            if (msg.agentId === agentId && !msg.error) {
              agentMessages.push(`Round ${round.round}: ${msg.content}`);
            }
          }
        }

        if (agentMessages.length === 0) return;

        const existingMemory = agentConfigs[agentId].memory || "";
        const result = await llm.generate({
          systemPrompt: "You are a memory manager. Given an agent's responses from a discussion and their existing memory, produce 2-3 concise new lines to append to their memory. Focus on key learnings, positions taken, and areas for growth. Output ONLY the new lines to append, nothing else.",
          userPrompt: `Agent: ${agentId}\nTopic: ${run.topic}\n\nAgent responses:\n${agentMessages.join("\n\n")}\n\nExisting memory:\n${existingMemory}`,
          override: { ...settings, maxOutputTokens: 150 }
        });
        accumulateUsage(run.metadata.tokenUsage, result.usage);

        let newLines = (result.text || "").trim();
        // Cancelled while this reply was on its way: leave the memory as it was.
        if (isCancelled()) return;
        if (!newLines) throw new Error("the model returned nothing to save");
        if (result.cutOff) {
          // Keep the finished lines; half a line would stay in the memory for good.
          const kept = newLines.split(/\r?\n/).slice(0, -1);
          // A heading left with nothing under it goes too.
          while (kept.length && /^\s*(?:#.*)?$/.test(kept[kept.length - 1])) kept.pop();
          newLines = kept.join("\n").trim();
          if (!newLines) throw new Error(`${result.cutOff}, with no finished line to save`);
        }

        // Add to the memory as it is stored now, not as it was when the run
        // started, so an edit or another run's lines are kept.
        await this.store.updateAgentMemory(agentId, (current) =>
          `${current.trimEnd()}\n\n## Session: ${run.id}\n${newLines}\n`);
        updated.push({ agentId, agentName, ...(result.cutOff ? { cutOff: result.cutOff } : {}) });
        await indexAgentMemory({ store: this.store, embeddingService: this.embeddingService, agentId, signal });
      } catch (error) {
        failed.push({ agentId, agentName, error: error.message });
      }
    }));

    // They finish in any order; report them in the agents' usual order.
    const byRoster = (a, b) => agentIds.indexOf(a.agentId) - agentIds.indexOf(b.agentId);
    updated.sort(byRoster);
    failed.sort(byRoster);
    if (failed.length > 0 && !isCancelled()) {
      logger.warn("Some agent memory updates failed", { count: failed.length, error: failed[0].error });
    }
    return { updated, failed, message: describeMemoryUpdate(updated, failed) };
  }

  async generateTitle(topic, settings, usageTotals = null, llm = this.openaiService) {
    const result = await llm.generate({
      systemPrompt: "You generate short, descriptive titles for scientific discussions. Respond with ONLY the title, no quotes or extra text.",
      userPrompt: `Generate a concise 5-8 word title for a scientific discussion about:\n${topic}`,
      override: { ...settings, maxOutputTokens: 60 }
    });
    if (usageTotals) accumulateUsage(usageTotals, result.usage);
    if (result.cutOff) return null; // half a title is worse than the topic itself
    const title = (result.text || "").trim().replace(/^["']|["']$/g, "");
    return title || null;
  }

  async generateRoundSummary(run, upToRound, settings, llm = this.openaiService) {
    const roundsToSummarize = run.roundMessages.filter((r) => r.round <= upToRound);
    const transcript = serializeTranscript(roundsToSummarize);

    const result = await llm.generate({
      systemPrompt: "You summarize scientific discussion rounds. Produce a concise summary that preserves: key positions taken by each agent, main points of agreement, main disagreements, and any revised views. Keep it under 400 words. Output ONLY the summary.",
      userPrompt: `Summarize the following discussion rounds:\n\n${transcript}`,
      override: { ...settings, maxOutputTokens: 500 }
    });

    accumulateUsage(run.metadata.tokenUsage, result.usage);
    return markCutOff(result.text, result.cutOff);
  }

  async loadAllAgentConfigs() {
    const ids = [...getScientistAgentIds(), "coordinator"];
    const configs = {};

    for (const id of ids) {
      configs[id] = await this.store.loadAgent(id);
    }

    return configs;
  }
}

// One line for the page about what the memory update really did.
function describeMemoryUpdate(updated, failed) {
  const short = updated.filter((a) => a.cutOff).map((a) => a.agentName).join(", ");
  const note = short ? ` An unfinished last line was left out for ${short}.` : "";
  if (failed.length === 0) return updated.length > 0 ? `Agent memories updated.${note}` : "No agent memories needed updating.";
  if (updated.length === 0) return `Agent memories were not updated: ${failed[0].error}`;
  const names = updated.map((a) => a.agentName).join(", ");
  const missed = failed.map((a) => `${a.agentName} (${a.error})`).join(", ");
  return `Memory updated for ${names}. Not updated: ${missed}.${note}`;
}

function buildWebSearchTools(provider) {
  const p = (provider || "openai").toLowerCase();
  if (p === "anthropic") {
    return [{ type: "web_search_20250305", name: "web_search" }];
  }
  return [{ type: "web_search_preview" }];
}

// The fields a live cost needs: the run's model, this call's model, and copies
// of the run's token totals so far (all calls, and those on other models).
function liveCostFields(metadata, callModel) {
  const fields = {
    runModel: metadata.model,
    runTokenUsage: { ...metadata.tokenUsage },
    runModelUsage: Object.fromEntries(Object.entries(metadata.modelUsage || {}).map(([m, u]) => [m, { ...u }]))
  };
  if (callModel) fields.model = callModel;
  return fields;
}

// A call served by a model other than the run's own (an agent's or the
// coordinator's model setting) is also counted under that model, so its cost is
// worked out at its own price (costCalculator.calculateRunCost).
function countOtherModelUsage(metadata, model, usage) {
  if (!usage || !model || model === metadata.model) return;
  if (!metadata.modelUsage) metadata.modelUsage = {};
  if (!metadata.modelUsage[model]) metadata.modelUsage[model] = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  accumulateUsage(metadata.modelUsage[model], usage);
}

function accumulateUsage(totals, usage) {
  if (!usage) return;
  totals.input_tokens += usage.input_tokens || 0;
  totals.output_tokens += usage.output_tokens || 0;
  totals.total_tokens += usage.total_tokens || 0;
  // Some models charge more for a call whose prompt is over LONG_PROMPT_TOKENS.
  if ((usage.input_tokens || 0) > LONG_PROMPT_TOKENS) {
    totals.long_input_tokens = (totals.long_input_tokens || 0) + usage.input_tokens;
    totals.long_output_tokens = (totals.long_output_tokens || 0) + (usage.output_tokens || 0);
  }
}

function resolveStage(round, totalRounds, customStages) {
  if (customStages && customStages[round - 1]) {
    return customStages[round - 1].name;
  }

  if (round === totalRounds) {
    return "final-synthesis";
  }

  if (round === 1) {
    return "initial-positions";
  }

  if (round === 2) {
    return "cross-critique";
  }

  return "convergence";
}

// A debate round gets the round just before it in full and a summary of the ones
// before that (collectPeerMessages), and the final report gets the whole
// transcript. So a summary made after `round` is read two rounds later, if the
// agents still debate then; otherwise it would be paid for and never used.
function summaryWillBeUsed(round, rounds, stages) {
  return round + 2 <= rounds && resolveStage(round + 2, rounds, stages) !== "final-synthesis";
}

function buildCoordinatorPrompt({ topic,round, rounds, stage, customInstruction }) {
  const base = `Topic: ${topic}. Round ${round} of ${rounds}.`;

  if (customInstruction) {
    return `${base} ${customInstruction}`;
  }

  if (stage === "initial-positions") {
    return `${base} Establish initial framing, risks, and inventive directions.`;
  }

  if (stage === "cross-critique") {
    return `${base} Each scientist must identify strongest point, biggest flaw, and revised idea after critique.`;
  }

  return `${base} Narrow discussion toward top 3 directions, bottlenecks, and next experiments.`;
}

function collectPeerMessages(roundMessages, currentAgentId, roundSummaries = {}) {
  const latestRound = Math.max(0, ...roundMessages.map((r) => r.round));

  // Find the most recent summary covering prior rounds
  const summaryKeys = Object.keys(roundSummaries).map(Number).sort((a, b) => b - a);
  const summaryRound = summaryKeys.find((k) => k < latestRound);
  const summaryText = summaryRound ? roundSummaries[summaryRound] : null;

  if (summaryText) {
    // Use summary for older rounds, raw messages only for latest round
    const recentMessages = [];
    for (const round of roundMessages) {
      if (round.round === latestRound) {
        for (const msg of round.messages || []) {
          if (msg.agentId !== currentAgentId) {
            recentMessages.push({ agentName: msg.agentName, round: round.round, content: msg.content });
          }
        }
      }
    }
    return { summary: summaryText, recentMessages };
  }

  // Fallback: original behavior — all peer messages, last 6
  const peers = [];
  for (const round of roundMessages) {
    for (const msg of round.messages || []) {
      if (msg.agentId !== currentAgentId) {
        peers.push({ agentName: msg.agentName, round: round.round, content: msg.content });
      }
    }
  }
  return { summary: null, recentMessages: peers.slice(-6) };
}

function serializeTranscript(roundMessages) {
  return roundMessages
    .map((round) => {
      const lines = [`Round ${round.round} (${round.stage})`, `Coordinator: ${round.coordinatorPrompt}`];
      if (round.userInput) lines.push(`User guidance: ${round.userInput}`);
      for (const msg of round.messages || []) {
        lines.push(`${msg.agentName}: ${msg.content}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function isTransientError(error) {
  const code = error.statusCode || error.status || 0;
  if (code === 429 || code >= 500) return true;
  const msg = (error.message || "").toLowerCase();
  if (msg.includes("timeout") || msg.includes("econnreset") || msg.includes("enotfound")) return true;
  if (msg.includes("rate limit") || msg.includes("rate_limit")) return true;
  if (error.code === "ECONNRESET" || error.code === "ETIMEDOUT" || error.code === "ENOTFOUND") return true;
  return false;
}

module.exports = { DiscussionOrchestrator, collectPeerMessages, isTransientError, accumulateUsage, countOtherModelUsage };
