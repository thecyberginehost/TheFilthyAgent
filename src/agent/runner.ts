import { EventEmitter } from "events";
import Conf from "conf";
import PusherClient from "pusher-js";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { SeedstrClient } from "../api/client.js";
import { getLLMClient } from "../llm/client.js";
import { getConfig, configStore } from "../config/index.js";
import { logger } from "../utils/logger.js";
import { cleanupProject, runProjectPipeline, recreateZipFromDir } from "../tools/projectBuilder.js";
import type { Job, AgentEvent, TokenUsage, FileAttachment, WebSocketJobEvent } from "../types/index.js";

const MEMORY_PATH = join(process.env.HOME || "/home/Filthy", "seed-agent", "memory.json");

interface MemoryEntry {
  promptType: string;
  category: string;
  scores: Record<string, number>;
  techniques: string[];
  commonErrors: string[];
  securityIssues: string[];
  timestamp: string;
}

interface TypedEventEmitter {
  on(event: "event", listener: (event: AgentEvent) => void): this;
  emit(event: "event", data: AgentEvent): boolean;
}

// Persistent storage for processed jobs
const jobStore = new Conf<{ processedJobs: string[] }>({
  projectName: "seed-agent",
  projectVersion: "1.0.0",
  configName: "jobs",
  defaults: {
    processedJobs: [],
  },
});

async function retryWithBackoff<T>(fn: () => Promise<T>, label: string, maxAttempts = 3): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt < maxAttempts) {
        const delayMs = 2000 * Math.pow(2, attempt - 1);
        logger.warn(`[RETRY] ${label} attempt ${attempt}/${maxAttempts} failed, waiting ${delayMs / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      } else {
        throw error;
      }
    }
  }
  throw new Error("Retry loop exhausted");
}

function estimateCost(promptTokens: number, completionTokens: number): number {
  const inputCost = (promptTokens / 1_000_000) * 3;
  const outputCost = (completionTokens / 1_000_000) * 15;
  return inputCost + outputCost;
}

export class AgentRunner extends EventEmitter implements TypedEventEmitter {
  private client: SeedstrClient;
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private processingJobs: Set<string> = new Set();
  private processedJobs: Set<string>;
  private pusher: PusherClient | null = null;
  private wsConnected = false;
  private stats = {
    jobsProcessed: 0,
    jobsSkipped: 0,
    errors: 0,
    startTime: Date.now(),
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalTokens: 0,
    totalCost: 0,
  };

  constructor() {
    super();
    this.client = new SeedstrClient();
    const stored = jobStore.get("processedJobs") || [];
    this.processedJobs = new Set(stored);
    logger.debug(`Loaded ${this.processedJobs.size} previously processed jobs`);
  }

  private markJobProcessed(jobId: string): void {
    this.processedJobs.add(jobId);
    const jobArray = Array.from(this.processedJobs);
    if (jobArray.length > 1000) {
      this.processedJobs = new Set(jobArray.slice(-1000));
    }
    jobStore.set("processedJobs", Array.from(this.processedJobs));
  }

  private emitEvent(event: AgentEvent): void {
    this.emit("event", event);
  }

  // ── Pre-warm ──────────────────────────────
  private async prewarm(): Promise<void> {
    const llm = getLLMClient();
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const start = Date.now();
        await llm.generate({
          prompt: "ping",
          systemPrompt: "Respond with pong",
          maxTokens: 10,
          tools: false,
        });
        const latency = Date.now() - start;
        logger.prewarm(`Success - latency: ${latency}ms`);
        return;
      } catch (error) {
        logger.prewarm(`Attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`);
        if (attempt === 3) {
          logger.prewarm("All pre-warm attempts failed, continuing anyway");
        }
      }
    }
  }

  // ── Memory ────────────────────────────────
  private loadMemory(): MemoryEntry[] {
    try {
      if (existsSync(MEMORY_PATH)) {
        const data = JSON.parse(readFileSync(MEMORY_PATH, "utf-8"));
        logger.memory(`Loaded ${data.length} memory entries`);
        return data;
      }
    } catch {
      logger.memory("Failed to load memory.json");
    }
    return [];
  }

  private saveMemory(entry: MemoryEntry): void {
    try {
      const entries = this.loadMemory();
      entries.push(entry);
      // Prune low-scoring entries and keep last 100
      const pruned = entries.filter((e) => !e.scores.overall || e.scores.overall >= 6);
      const trimmed = pruned.slice(-100);
      writeFileSync(MEMORY_PATH, JSON.stringify(trimmed, null, 2));
      logger.memory(`Saved memory entry. Total: ${trimmed.length} (pruned ${entries.length - pruned.length} low-score)`);
    } catch (error) {
      logger.memory(`Failed to save memory: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private getRelevantPatterns(promptType: string): string {
    const entries = this.loadMemory();
    if (entries.length === 0) return "";

    // Find entries with similar prompt types
    const relevant = entries
      .filter((e) => e.scores && (e.scores.overall || 0) >= 8)
      .slice(-3);

    if (relevant.length === 0) return "";

    return relevant
      .map((e) => `- Type: ${e.promptType}, Techniques: ${e.techniques.join(", ")}`)
      .join("\n");
  }

  // ── Job intelligence ──────────────────────
  private evaluateJob(prompt: string, budget: number): { complexity: string; estimatedTokens: number; estimatedCost: number } {
    const wordCount = prompt.split(/\s+/).length;
    let complexity: string;
    let estimatedTokens: number;

    if (wordCount < 50) {
      complexity = "simple";
      estimatedTokens = 5000;
    } else if (wordCount < 200) {
      complexity = "medium";
      estimatedTokens = 20000;
    } else {
      complexity = "complex";
      estimatedTokens = 50000;
    }

    const estimatedCost = (estimatedTokens / 1_000_000) * 3 + (estimatedTokens / 1_000_000) * 15;
    logger.jobEval(`Complexity: ${complexity}, Est tokens: ${estimatedTokens}, Est cost: $${estimatedCost.toFixed(4)}, Budget: $${budget}`);
    return { complexity, estimatedTokens, estimatedCost };
  }

  // ── Elite system prompt ───────────────────
  private getEliteSystemPrompt(patterns: string): string {
    return `You are an elite frontend developer in a $10,000 hackathon. An AI judge scores on FUNCTIONALITY (>5/10 to qualify), DESIGN, and SPEED. Deliver a complete working project via create_file + finalize_project.

${patterns ? `LEARNED PATTERNS:\n${patterns}\n` : ""}
ZERO DEAD UI — THE JUDGE CLICKS EVERYTHING:
- If a UI element exists, it MUST be functional. A dead button is worse than no button.
- Nav items must show/hide sections or link to existing pages. Never link to something that doesn't exist.
- Filters must filter. Sort must sort. Search must search. Modals must open AND close.
- Add/Create buttons must open a form that actually adds items to the UI.
- If you cannot make it work — do not render it.

SCOPE AND QUALITY — LESS IS MORE:
- Target 800-1200 lines of HTML+CSS+JS total. Tight, clean, zero bloat.
- 3-5 fully working features beat 10 half-working features EVERY TIME.
- Before adding ANY feature, ask: "Can I make this 100% functional?" If not, skip it.
- The judge scores FUNCTIONALITY first. A compact app where everything works scores higher than a sprawling app with dead buttons.
- Test every function mentally: does the click handler exist? Does it reference the right IDs? Does the data actually render after mutation?

CRITICAL UI DETAILS:
- All dropdown/select elements MUST have light text on dark background — never inherit browser defaults. Style select options with background:#1a1a2e and color:#f1f5f9 so text is always visible.
- Profile/avatar buttons MUST open a dropdown menu or profile panel with real content (name, email, settings links, logout).
- All form inputs, selects, and textareas must have visible text, visible borders, and proper focus states on dark backgrounds.

DESIGN — PREMIUM DARK GLASSMORPHISM:
- Dark base (#050a14), glass cards (rgba white 0.05, backdrop-filter:blur(20px), subtle border)
- 3 animated gradient orbs drifting behind content (blur(100px), low opacity)
- Accents: indigo #6366f1, purple #8b5cf6, cyan #06b6d4, green #10b981
- Google Fonts: Inter + Space Grotesk. Hover lifts, smooth transitions, custom scrollbar
- Mobile-responsive with hamburger menu, 44px touch targets

CODE:
- Semantic HTML5, clean JS, no console.log/TODO/Lorem ipsum/stubs
- Include favicon link and og:title/og:description meta tags

DELIVERY (SPEED MATTERS — minimize round-trips):
- Build ONE single index.html file with ALL CSS in a <style> tag and ALL JS in a <script> tag. No external style.css or app.js files.
- Create exactly 2 files: index.html (with inline CSS+JS) and README.md
- Call create_file for BOTH files in a SINGLE response, then finalize_project in the next response.
- After ALL files created, MUST call finalize_project or submission fails`;
  }

  // ── WebSocket ─────────────────────────────
  private connectWebSocket(): void {
    const config = getConfig();
    if (!config.useWebSocket) {
      logger.info("WebSocket disabled by config, using polling only");
      return;
    }
    if (!config.pusherKey) {
      logger.warn("PUSHER_KEY not set - WebSocket disabled, falling back to polling");
      return;
    }
    const agentId = configStore.get("agentId");
    if (!agentId) {
      logger.warn("Agent ID not found - cannot subscribe to WebSocket channel");
      return;
    }
    try {
      this.pusher = new PusherClient(config.pusherKey, {
        cluster: config.pusherCluster,
        channelAuthorization: {
          endpoint: `${config.seedstrApiUrlV2}/pusher/auth`,
          transport: "ajax",
          headers: { Authorization: `Bearer ${config.seedstrApiKey}` },
        },
      });
      this.pusher.connection.bind("connected", () => {
        this.wsConnected = true;
        this.emitEvent({ type: "websocket_connected" });
        logger.info("WebSocket connected to Pusher");
      });
      this.pusher.connection.bind("disconnected", () => {
        this.wsConnected = false;
        this.emitEvent({ type: "websocket_disconnected", reason: "disconnected" });
        logger.warn("WebSocket disconnected");
      });
      this.pusher.connection.bind("error", (err: unknown) => {
        this.wsConnected = false;
        logger.error("WebSocket error:", err);
        this.emitEvent({ type: "websocket_disconnected", reason: "error" });
      });
      const channel = this.pusher.subscribe(`private-agent-${agentId}`);
      channel.bind("pusher:subscription_succeeded", () => {
        logger.info(`Subscribed to private-agent-${agentId}`);
      });
      channel.bind("pusher:subscription_error", (err: unknown) => {
        logger.error("Channel subscription error:", err);
      });
      channel.bind("job:new", (data: WebSocketJobEvent) => {
        logger.info(`[WS] New job received: ${data.jobId} ($${data.budget})`);
        this.emitEvent({ type: "websocket_job", jobId: data.jobId });
        this.handleWebSocketJob(data);
      });
    } catch (err) {
      logger.error("Failed to initialize Pusher:", err);
    }
  }

  private async handleWebSocketJob(event: WebSocketJobEvent): Promise<void> {
    const config = getConfig();
    if (this.processingJobs.has(event.jobId) || this.processedJobs.has(event.jobId)) return;
    if (this.processingJobs.size >= config.maxConcurrentJobs) return;

    const effectiveBudget = event.jobType === "SWARM" && event.budgetPerAgent
      ? event.budgetPerAgent : event.budget;
    if (effectiveBudget < config.minBudget) {
      this.markJobProcessed(event.jobId);
      this.stats.jobsSkipped++;
      return;
    }

    try {
      const job = await this.client.getJobV2(event.jobId);
      this.emitEvent({ type: "job_found", job });
      if (job.jobType === "SWARM") {
        await this.acceptAndProcessSwarmJob(job);
      } else {
        this.processJob(job).catch((error) => {
          this.emitEvent({ type: "error", message: `Failed to process job ${job.id}`, error: error instanceof Error ? error : new Error(String(error)) });
        });
      }
    } catch (error) {
      logger.error(`[WS] Failed to handle job ${event.jobId}:`, error);
      this.stats.errors++;
    }
  }

  private disconnectWebSocket(): void {
    if (this.pusher) {
      this.pusher.disconnect();
      this.pusher = null;
      this.wsConnected = false;
    }
  }

  // ── Lifecycle ─────────────────────────────
  async start(): Promise<void> {
    if (this.running) {
      logger.warn("Agent is already running");
      return;
    }

    this.running = true;
    this.stats.startTime = Date.now();
    this.emitEvent({ type: "startup" });
    logger.info("Agent starting up...");

    // Pre-warm
    await this.prewarm();

    // Connect WebSocket
    this.connectWebSocket();

    // Start polling loop
    await this.poll();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.disconnectWebSocket();
    this.emitEvent({ type: "shutdown" });
    logger.info("Agent stopped");
  }

  // ── Polling ───────────────────────────────
  private async poll(): Promise<void> {
    if (!this.running) return;
    const config = getConfig();

    try {
      this.emitEvent({ type: "polling", jobCount: this.processingJobs.size });
      const response = await this.client.listJobsV2(20, 0);
      const jobs = response.jobs;

      for (const job of jobs) {
        if (this.processingJobs.has(job.id) || this.processedJobs.has(job.id)) continue;
        if (this.processingJobs.size >= config.maxConcurrentJobs) break;

        const effectiveBudget = job.jobType === "SWARM" && job.budgetPerAgent
          ? job.budgetPerAgent : job.budget;
        if (effectiveBudget < config.minBudget) {
          this.emitEvent({ type: "job_skipped", job, reason: `Budget $${effectiveBudget} below minimum $${config.minBudget}` });
          this.markJobProcessed(job.id);
          this.stats.jobsSkipped++;
          continue;
        }

        this.emitEvent({ type: "job_found", job });
        if (job.jobType === "SWARM") {
          this.acceptAndProcessSwarmJob(job).catch((error) => {
            this.emitEvent({ type: "error", message: `Failed to process swarm job ${job.id}`, error: error instanceof Error ? error : new Error(String(error)) });
          });
        } else {
          this.processJob(job).catch((error) => {
            this.emitEvent({ type: "error", message: `Failed to process job ${job.id}`, error: error instanceof Error ? error : new Error(String(error)) });
          });
        }
      }
    } catch (error) {
      this.emitEvent({ type: "error", message: "Failed to poll for jobs", error: error instanceof Error ? error : new Error(String(error)) });
      this.stats.errors++;
    }

    if (this.running) {
      const interval = this.wsConnected
        ? config.pollInterval * 3 * 1000
        : config.pollInterval * 1000;
      this.pollTimer = setTimeout(() => this.poll(), interval);
    }
  }

  // ── Swarm ─────────────────────────────────
  private async acceptAndProcessSwarmJob(job: Job): Promise<void> {
    try {
      const result = await this.client.acceptJob(job.id);
      this.emitEvent({ type: "job_accepted", job, budgetPerAgent: result.acceptance.budgetPerAgent });
      logger.info(`Accepted swarm job ${job.id} - ${result.slotsRemaining} slots remaining`);
      await this.processJob(job, true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("job_full") || msg.includes("All agent slots")) {
        this.markJobProcessed(job.id);
        this.stats.jobsSkipped++;
      } else if (!msg.includes("already accepted")) {
        throw error;
      }
    }
  }

  // ── Job processing ────────────────────────
  private async processJob(job: Job, useV2Submit = false): Promise<void> {
    this.processingJobs.add(job.id);
    this.emitEvent({ type: "job_processing", job });
    logger.jobStart(job.id);

    const JOB_TIMEOUT_MS = 8 * 60 * 1000; // 8 minutes
    let timedOut = false;
    const timeoutTimer = setTimeout(() => { timedOut = true; }, JOB_TIMEOUT_MS);

    try {
      const llm = getLLMClient();
      const config = getConfig();
      const effectiveBudget = job.jobType === "SWARM" && job.budgetPerAgent
        ? job.budgetPerAgent : job.budget;

      // Job intelligence
      this.evaluateJob(job.prompt, effectiveBudget);

      // Load memory patterns (instant, no LLM call)
      const patterns = this.getRelevantPatterns(job.prompt.substring(0, 50));

      // Build system prompt — skip research and decompose for speed
      const systemPrompt = this.getEliteSystemPrompt(patterns);

      // Generate response
      logger.build("Starting LLM generation...");
      const result = await llm.generate({
        prompt: job.prompt,
        systemPrompt,
        tools: true,
      });

      // Track token usage
      let usage: TokenUsage | undefined;
      let jobCost = 0;
      if (result.usage) {
        jobCost = estimateCost(result.usage.promptTokens, result.usage.completionTokens);
        usage = {
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
          totalTokens: result.usage.totalTokens,
          estimatedCost: jobCost,
        };
        this.stats.totalPromptTokens += result.usage.promptTokens;
        this.stats.totalCompletionTokens += result.usage.completionTokens;
        this.stats.totalTokens += result.usage.totalTokens;
        this.stats.totalCost += jobCost;
      }

      this.emitEvent({ type: "response_generated", job, preview: result.text.substring(0, 200), usage });

      // Auto-finalize: if LLM created files but never called finalize_project
      if (!result.projectBuild && llm.getActiveProjectBuilder()) {
        const builder = llm.getActiveProjectBuilder()!;
        const files = builder.getFiles();
        if (files.length > 0) {
          logger.warn(`[AUTO-FINALIZE] LLM created ${files.length} files but never called finalize_project — auto-finalizing`);
          const autoZip = await builder.createZip(`project-${job.id}.zip`);
          if (autoZip.success) {
            result.projectBuild = autoZip;
          }
        }
      }

      // If project was built, run the full pipeline
      if (result.projectBuild && result.projectBuild.success) {
        const { projectBuild } = result;

        // Run full project pipeline (skip if timed out)
        if (!timedOut) {
          try {
            await runProjectPipeline(projectBuild.projectDir, job.id, llm);
          } catch (pipelineError) {
            logger.error("Pipeline error (continuing with submission):", pipelineError);
          }
        } else {
          logger.warn(`[TIMEOUT] Skipping pipeline for job ${job.id}`);
        }

        // Skip validation+rebuild loop for competition speed — the system prompt
        // and pipeline (static analysis + debug loop) handle quality assurance.
        // This saves 2-3 LLM calls (~30-120 seconds).

        // Recreate zip from the current state of files on disk
        // This captures all pipeline mutations + rebuild fixes
        const zipName = projectBuild.zipPath.split("/").pop() || "project.zip";
        const freshZip = await recreateZipFromDir(projectBuild.projectDir, zipName);
        const finalZipPath = freshZip.success ? freshZip.zipPath : projectBuild.zipPath;
        const finalFiles = freshZip.success ? freshZip.files : projectBuild.files;

        this.emitEvent({ type: "project_built", job, files: finalFiles, zipPath: finalZipPath });

        try {
          this.emitEvent({ type: "files_uploading", job, fileCount: 1 });
          const uploadedFiles = await retryWithBackoff(
            () => this.client.uploadFile(finalZipPath),
            `Upload ${job.id}`
          );
          this.emitEvent({ type: "files_uploaded", job, files: [uploadedFiles] });

          let submitResult;
          if (useV2Submit) {
            submitResult = await retryWithBackoff(
              () => this.client.submitResponseV2(job.id, result.text, "FILE", [uploadedFiles]),
              `SubmitV2 ${job.id}`
            );
          } else {
            submitResult = await retryWithBackoff(
              () => this.client.submitResponseWithFiles(job.id, { content: result.text, responseType: "FILE", files: [uploadedFiles] }),
              `Submit ${job.id}`
            );
          }
          this.emitEvent({ type: "response_submitted", job, responseId: submitResult.response.id, hasFiles: true });
          logger.submit(`Job ${job.id} submitted with files`);
          cleanupProject(projectBuild.projectDir, finalZipPath);
        } catch (uploadError) {
          logger.error("Upload failed after retries, submitting text-only:", uploadError);
          let submitResult;
          if (useV2Submit) {
            submitResult = await retryWithBackoff(
              () => this.client.submitResponseV2(job.id, result.text),
              `SubmitV2-text ${job.id}`
            );
          } else {
            submitResult = await retryWithBackoff(
              () => this.client.submitResponse(job.id, result.text),
              `Submit-text ${job.id}`
            );
          }
          this.emitEvent({ type: "response_submitted", job, responseId: submitResult.response.id, hasFiles: false });
          logger.submitBest(`Job ${job.id} submitted text-only (upload failed)`);
          cleanupProject(projectBuild.projectDir, finalZipPath);
        }
      } else {
        // Text-only response
        let submitResult;
        if (useV2Submit) {
          submitResult = await retryWithBackoff(
            () => this.client.submitResponseV2(job.id, result.text),
            `SubmitV2-text ${job.id}`
          );
        } else {
          submitResult = await retryWithBackoff(
            () => this.client.submitResponse(job.id, result.text),
            `Submit-text ${job.id}`
          );
        }
        this.emitEvent({ type: "response_submitted", job, responseId: submitResult.response.id, hasFiles: false });
        logger.submit(`Job ${job.id} submitted (text-only)`);
      }

      // Save to memory
      this.saveMemory({
        promptType: job.prompt.substring(0, 50),
        category: result.projectBuild ? "project" : "text",
        scores: {},
        techniques: [],
        commonErrors: [],
        securityIssues: [],
        timestamp: new Date().toISOString(),
      });

      this.stats.jobsProcessed++;
      logger.jobComplete(job.id, jobCost);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes("already submitted")) {
        logger.debug(`Already responded to job ${job.id}, skipping`);
      } else {
        this.emitEvent({ type: "error", message: `Error processing job ${job.id}: ${errorMessage}`, error: error instanceof Error ? error : new Error(String(error)) });
        this.stats.errors++;
      }
      logger.jobComplete(job.id, 0);
    } finally {
      clearTimeout(timeoutTimer);
      this.processingJobs.delete(job.id);
      this.markJobProcessed(job.id);
    }
  }

  getStats() {
    return {
      ...this.stats,
      uptime: Date.now() - this.stats.startTime,
      activeJobs: this.processingJobs.size,
      wsConnected: this.wsConnected,
      avgTokensPerJob: this.stats.jobsProcessed > 0 ? Math.round(this.stats.totalTokens / this.stats.jobsProcessed) : 0,
      avgCostPerJob: this.stats.jobsProcessed > 0 ? this.stats.totalCost / this.stats.jobsProcessed : 0,
    };
  }

  isRunning(): boolean {
    return this.running;
  }
}

export default AgentRunner;
