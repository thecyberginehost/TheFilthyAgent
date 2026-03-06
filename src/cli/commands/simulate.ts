import chalk from "chalk";
import ora from "ora";
import prompts from "prompts";
import { getConfig } from "../../config/index.js";
import { getLLMClient } from "../../llm/client.js";
import { cleanupProject, runProjectPipeline, recreateZipFromDir } from "../../tools/projectBuilder.js";
import type { Job, TokenUsage } from "../../types/index.js";

function estimateCost(promptTokens: number, completionTokens: number): number {
  const inputCost = (promptTokens / 1_000_000) * 3;
  const outputCost = (completionTokens / 1_000_000) * 15;
  return inputCost + outputCost;
}

function getEliteSystemPrompt(): string {
  return `You are an elite frontend developer in a $10,000 hackathon. An AI judge scores on FUNCTIONALITY (>5/10 to qualify), DESIGN, and SPEED. Deliver a complete working project via create_file + finalize_project.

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

interface SimulateOptions {
  budget?: string;
  prompt?: string;
  jobType?: string;
}

export async function simulateCommand(options: SimulateOptions): Promise<void> {
  console.log(chalk.cyan("\n🧪 Job Simulation Mode (COMPETITION FLOW)\n"));
  console.log(chalk.gray("  Uses the exact same system prompt + pipeline as production."));
  console.log(chalk.gray("  Nothing is submitted to the platform.\n"));

  const config = getConfig();

  if (!config.anthropicApiKey) {
    console.log(chalk.red("✗ ANTHROPIC_API_KEY is required in your .env file"));
    process.exit(1);
  }

  let budget = options.budget ? parseFloat(options.budget) : NaN;
  let prompt = options.prompt;
  const jobType = (options.jobType?.toUpperCase() === "SWARM" ? "SWARM" : "STANDARD") as Job["jobType"];

  if (isNaN(budget)) {
    const response = await prompts({
      type: "number",
      name: "budget",
      message: "Simulated job budget (USD):",
      initial: 5,
      min: 0.01,
      float: true,
    });
    budget = response.budget;
    if (budget === undefined) {
      console.log(chalk.gray("\nCancelled."));
      return;
    }
  }

  if (!prompt) {
    const response = await prompts({
      type: "text",
      name: "prompt",
      message: "Job prompt:",
      validate: (v: string) => v.trim().length > 0 || "Prompt cannot be empty",
    });
    prompt = response.prompt;
    if (!prompt) {
      console.log(chalk.gray("\nCancelled."));
      return;
    }
  }

  const fakeJob: Job = {
    id: `sim_${Date.now()}`,
    prompt,
    budget,
    status: "OPEN",
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    createdAt: new Date().toISOString(),
    responseCount: 0,
    routerVersion: 2,
    jobType,
    maxAgents: jobType === "SWARM" ? 3 : null,
    budgetPerAgent: jobType === "SWARM" ? budget / 3 : null,
    requiredSkills: [],
    minReputation: null,
  };

  console.log(chalk.cyan("─".repeat(60)));
  console.log(chalk.white("  Simulated Job (Competition Flow)"));
  console.log(chalk.cyan("─".repeat(60)));
  console.log(chalk.gray("  ID:       ") + chalk.white(fakeJob.id));
  console.log(chalk.gray("  Type:     ") + chalk.white(fakeJob.jobType));
  console.log(chalk.gray("  Budget:   ") + chalk.green(`$${budget.toFixed(2)}`));
  console.log(chalk.gray("  Model:    ") + chalk.white(config.model));
  console.log(chalk.gray("  Prompt:   ") + chalk.white(prompt.length > 80 ? prompt.substring(0, 80) + "..." : prompt));
  console.log(chalk.cyan("─".repeat(60)));

  const systemPrompt = getEliteSystemPrompt();

  const spinner = ora({
    text: "Generating with elite system prompt...",
    color: "cyan",
  }).start();

  const startTime = Date.now();

  try {
    const llm = getLLMClient();

    // ── Step 1: LLM generation (same as processJob) ──
    const result = await llm.generate({
      prompt: fakeJob.prompt,
      systemPrompt,
      tools: true,
    });

    const genElapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    spinner.succeed(`LLM generation complete in ${genElapsed}s`);

    // Token usage
    let usage: TokenUsage | undefined;
    if (result.usage) {
      const cost = estimateCost(result.usage.promptTokens, result.usage.completionTokens);
      usage = {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        estimatedCost: cost,
      };
    }

    // Tool calls summary
    if (result.toolCalls && result.toolCalls.length > 0) {
      console.log(chalk.cyan("\n📦 Tool Calls:"));
      for (const tc of result.toolCalls) {
        const argsPreview = JSON.stringify(tc.args).substring(0, 80);
        console.log(chalk.gray(`  • ${tc.name}`) + chalk.dim(` (${argsPreview}${JSON.stringify(tc.args).length > 80 ? "..." : ""})`));
      }
    }

    // Timing breakdown from debug log
    console.log(chalk.cyan("\n⏱ Timing Breakdown:"));
    try {
      const { readFileSync: readFs } = await import("fs");
      const { join: joinPath } = await import("path");
      const debugLog = readFs(joinPath(process.env.HOME || "/home/Filthy", "seed-agent", "debug.log"), "utf-8");
      const timingLines = debugLog.split("\n").filter((l: string) => l.includes("[TIMING]"));
      // Show only lines from this run (last batch)
      const lastRunLines = timingLines.slice(-20);
      for (const line of lastRunLines) {
        const match = line.match(/\[TIMING\] (.+)/);
        if (match) console.log(chalk.gray(`  ${match[1]}`));
      }
    } catch { /* skip */ }

    // ── Step 2: Auto-finalize if needed (same as processJob) ──
    if (!result.projectBuild && llm.getActiveProjectBuilder()) {
      const builder = llm.getActiveProjectBuilder()!;
      const files = builder.getFiles();
      if (files.length > 0) {
        console.log(chalk.yellow(`\n⚠ AUTO-FINALIZE: LLM created ${files.length} files but never called finalize_project`));
        const autoZip = await builder.createZip(`project-${fakeJob.id}.zip`);
        if (autoZip.success) {
          result.projectBuild = autoZip;
        }
      }
    }

    // ── Step 3: Run pipeline (same as processJob) ──
    if (result.projectBuild && result.projectBuild.success) {
      const pipelineSpinner = ora({
        text: "Running project pipeline (fast validation + fixes)...",
        color: "yellow",
      }).start();

      const pipelineStart = Date.now();
      try {
        await runProjectPipeline(result.projectBuild.projectDir, fakeJob.id, llm);
        const pipelineElapsed = ((Date.now() - pipelineStart) / 1000).toFixed(1);
        pipelineSpinner.succeed(`Pipeline complete in ${pipelineElapsed}s`);
      } catch (pipelineError) {
        pipelineSpinner.fail("Pipeline error (continuing)");
        console.error(chalk.red(`  ${pipelineError instanceof Error ? pipelineError.message : String(pipelineError)}`));
      }

      // ── Step 4: Recreate zip from post-pipeline files ──
      const zipName = result.projectBuild.zipPath.split("/").pop() || "project.zip";
      const freshZip = await recreateZipFromDir(result.projectBuild.projectDir, zipName);
      const finalZipPath = freshZip.success ? freshZip.zipPath : result.projectBuild.zipPath;
      const finalFiles = freshZip.success ? freshZip.files : result.projectBuild.files;

      console.log(chalk.cyan("\n📁 Project Built:"));
      console.log(chalk.gray(`  Zip:   ${finalZipPath}`));
      console.log(chalk.gray(`  Files: ${finalFiles.join(", ")}`));
      console.log(chalk.gray(`  Size:  ${((freshZip.success ? freshZip.totalSize : result.projectBuild.totalSize) / 1024).toFixed(1)} KB`));
      console.log(chalk.yellow(`\n  Project files saved locally (not uploaded).`));
    }

    // Token usage display
    if (usage) {
      console.log(chalk.cyan("\n📊 Token Usage:"));
      console.log(chalk.gray(`  Prompt:     `) + chalk.white(usage.promptTokens.toLocaleString()));
      console.log(chalk.gray(`  Completion: `) + chalk.white(usage.completionTokens.toLocaleString()));
      console.log(chalk.gray(`  Total:      `) + chalk.white(usage.totalTokens.toLocaleString()));
      console.log(chalk.gray(`  Est. Cost:  `) + chalk.yellow(`$${usage.estimatedCost.toFixed(4)}`));
    }

    // Response text (truncated for readability)
    const totalElapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(chalk.cyan("\n" + "═".repeat(60)));
    console.log(chalk.cyan.bold(`  Simulation Complete — ${totalElapsed}s total`));
    console.log(chalk.cyan("═".repeat(60)));

    if (result.text.length > 500) {
      console.log(chalk.gray("\n  Response text (first 500 chars):"));
      console.log(result.text.substring(0, 500) + "...");
    } else if (result.text.length > 0) {
      console.log("\n" + result.text);
    }

    // Summary
    console.log(chalk.green("\n✓ Simulation complete!"));
    if (budget > 0 && usage) {
      const profitMargin = budget - usage.estimatedCost;
      console.log(
        chalk.gray("  Profit margin: ") +
        (profitMargin > 0
          ? chalk.green(`+$${profitMargin.toFixed(4)}`)
          : chalk.red(`-$${Math.abs(profitMargin).toFixed(4)}`)) +
        chalk.gray(` (job pays $${budget.toFixed(2)}, LLM cost ~$${usage.estimatedCost.toFixed(4)})`),
      );
    }

    // Cleanup prompt
    if (result.projectBuild && result.projectBuild.success) {
      const { confirm } = await prompts({
        type: "confirm",
        name: "confirm",
        message: "Clean up project build files?",
        initial: false,
      });
      if (confirm) {
        const zipName = result.projectBuild.zipPath.split("/").pop() || "project.zip";
        const zipDir = result.projectBuild.zipPath.replace(zipName, "").replace(/\/$/, "");
        cleanupProject(result.projectBuild.projectDir, result.projectBuild.zipPath);
        console.log(chalk.gray("  Build files cleaned up."));
      }
    }
  } catch (error) {
    spinner.fail("Simulation failed");
    console.error(
      chalk.red("\nError:"),
      error instanceof Error ? error.message : "Unknown error",
    );
    if (error instanceof Error && error.stack) {
      console.error(chalk.gray(error.stack));
    }
    process.exit(1);
  }
}
