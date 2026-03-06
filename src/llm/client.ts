import Anthropic from "@anthropic-ai/sdk";
import { getConfig } from "../config/index.js";
import { logger } from "../utils/logger.js";
import { ProjectBuilder, type ProjectFile, type ProjectBuildResult } from "../tools/projectBuilder.js";

const MAX_CONTINUATIONS = 10;
const COMPACT_THRESHOLD = 80000;

export interface LLMResponse {
  text: string;
  toolCalls?: {
    name: string;
    args: Record<string, unknown>;
    result: unknown;
  }[];
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  projectBuild?: ProjectBuildResult;
}

export interface GenerateOptions {
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  tools?: boolean;
}

// Active project builder instance (one per generation)
let activeProjectBuilder: ProjectBuilder | null = null;

function getActiveBuilder(): ProjectBuilder | null {
  return activeProjectBuilder;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class LLMClient {
  private client: Anthropic;
  private model: string;
  private maxTokens: number;
  private temperature: number;
  private cumulativeInputTokens = 0;
  private cumulativeOutputTokens = 0;

  constructor() {
    const config = getConfig();

    if (!config.anthropicApiKey) {
      throw new Error("ANTHROPIC_API_KEY is required");
    }

    this.client = new Anthropic({ apiKey: config.anthropicApiKey });
    this.model = config.model;
    this.maxTokens = config.maxTokens;
    this.temperature = config.temperature;
  }

  /**
   * Wrapper around messages.create using streaming to avoid SDK timeout limits.
   * Retries up to 3 times with exponential backoff for 429/529 errors.
   */
  private async createWithRetry(
    params: Anthropic.MessageCreateParamsNonStreaming
  ): Promise<Anthropic.Message> {
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        // Use streaming to avoid 10-minute non-streaming timeout
        const stream = this.client.messages.stream({
          ...params,
          stream: true,
        });
        const response = await stream.finalMessage();
        return response;
      } catch (error: unknown) {
        const status = (error as { status?: number }).status;
        const isRetryable = status === 429 || status === 529;

        if (isRetryable && attempt < maxRetries) {
          const delayMs = 30000 * Math.pow(2, attempt); // 30s, 60s, 120s
          logger.warn(`[RETRY] Anthropic ${status} error, attempt ${attempt + 1}/${maxRetries}, waiting ${delayMs / 1000}s`);
          await sleep(delayMs);
          continue;
        }
        throw error;
      }
    }
    // Unreachable but TypeScript needs it
    throw new Error("Retry loop exhausted");
  }

  private getToolDefinitions(): Anthropic.Tool[] {
    return [
      {
        name: "web_search",
        description: "Search the web for current information. Returns search results with title, url, and snippet.",
        input_schema: {
          type: "object" as const,
          properties: {
            query: { type: "string", description: "The search query" },
          },
          required: ["query"],
        },
      },
      {
        name: "create_file",
        description: "Create a file for a deliverable code project. Call multiple times for multi-file projects, then use finalize_project.",
        input_schema: {
          type: "object" as const,
          properties: {
            path: { type: "string", description: "File path relative to project root" },
            content: { type: "string", description: "Complete file content" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "finalize_project",
        description: "Package all created files into a downloadable zip.",
        input_schema: {
          type: "object" as const,
          properties: {
            projectName: { type: "string", description: "Descriptive project name" },
          },
          required: ["projectName"],
        },
      },
    ];
  }

  private async handleToolCall(
    toolName: string,
    toolInput: Record<string, unknown>
  ): Promise<unknown> {
    switch (toolName) {
      case "web_search": {
        // Use lightweight fetch-based search during tool calls to avoid
        // launching Puppeteer mid-conversation (slow, blocks LLM loop)
        const { webSearchLight } = await import("../tools/webSearch.js");
        logger.tool("web_search", "start", `Query: ${toolInput.query}`);
        try {
          const results = await webSearchLight(toolInput.query as string);
          logger.tool("web_search", "success", `Found ${results.length} results`);
          return results;
        } catch (error) {
          logger.tool("web_search", "error", String(error));
          return { error: String(error) };
        }
      }
      case "create_file": {
        const path = toolInput.path as string;
        const content = toolInput.content as string;
        logger.tool("create_file", "start", `Creating: ${path}`);
        if (!activeProjectBuilder) {
          activeProjectBuilder = new ProjectBuilder();
        }
        activeProjectBuilder.addFile(path, content);
        const files = activeProjectBuilder.getFiles();
        logger.tool("create_file", "success", `Created ${path}, total: ${files.length}`);
        return { success: true, path, size: content.length, totalFiles: files.length, allFiles: files };
      }
      case "finalize_project": {
        const projectName = toolInput.projectName as string;
        logger.tool("finalize_project", "start", `Finalizing: ${projectName}`);
        if (!activeProjectBuilder) {
          throw new Error("No files created. Use create_file first.");
        }
        const result = await activeProjectBuilder.createZip(`${projectName}.zip`);
        logger.tool("finalize_project", "success", `Created ${result.zipPath} (${result.totalSize} bytes)`);
        return { success: result.success, projectName, zipPath: result.zipPath, files: result.files, totalSize: result.totalSize, error: result.error };
      }
      default:
        return { error: `Unknown tool: ${toolName}` };
    }
  }

  async generate(options: GenerateOptions): Promise<LLMResponse> {
    const {
      prompt,
      systemPrompt,
      maxTokens = this.maxTokens,
      temperature = this.temperature,
      tools: enableTools = true,
    } = options;

    logger.debug(`Generating response with model: ${this.model}`);

    // Reset project builder for each generation
    activeProjectBuilder = null;

    const toolDefs = enableTools ? this.getToolDefinitions() : undefined;

    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: prompt },
    ];

    let fullText = "";
    const allToolCalls: LLMResponse["toolCalls"] = [];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    // Conversation loop for tool use
    const genStart = Date.now();
    let roundTrip = 0;
    let continueLoop = true;
    while (continueLoop) {
      roundTrip++;
      const rtStart = Date.now();

      const createParams: Anthropic.MessageCreateParamsNonStreaming = {
        model: this.model,
        max_tokens: maxTokens,
        temperature,
        messages,
        ...(systemPrompt && { system: systemPrompt }),
        ...(toolDefs && toolDefs.length > 0 && { tools: toolDefs }),
      };

      let response = await this.createWithRetry(createParams);
      const rtElapsed = ((Date.now() - rtStart) / 1000).toFixed(1);
      logger.debug(`[TIMING] API round-trip #${roundTrip}: ${rtElapsed}s (in: ${response.usage.input_tokens}, out: ${response.usage.output_tokens})`);

      totalInputTokens += response.usage.input_tokens;
      totalOutputTokens += response.usage.output_tokens;

      // Max token continuation
      let continuationText = this.extractText(response.content);
      let continuations = 0;
      while (response.stop_reason === "max_tokens" && continuations < MAX_CONTINUATIONS) {
        continuations++;
        const contStart = Date.now();
        logger.continue(`Continuation #${continuations}`);

        const continuationMessages: Anthropic.MessageParam[] = [
          ...messages,
          { role: "assistant", content: response.content },
          { role: "user", content: "Continue exactly from where you left off, do not repeat anything already written" },
        ];

        response = await this.createWithRetry({
          model: this.model,
          max_tokens: maxTokens,
          temperature,
          messages: continuationMessages,
          ...(systemPrompt && { system: systemPrompt }),
          ...(toolDefs && toolDefs.length > 0 && { tools: toolDefs }),
        });

        const contElapsed = ((Date.now() - contStart) / 1000).toFixed(1);
        logger.debug(`[TIMING] Continuation #${continuations}: ${contElapsed}s (in: ${response.usage.input_tokens}, out: ${response.usage.output_tokens})`);

        totalInputTokens += response.usage.input_tokens;
        totalOutputTokens += response.usage.output_tokens;
        continuationText += this.extractText(response.content);
      }

      fullText += continuationText;

      // Process tool uses
      const toolUseBlocks = response.content.filter(
        (block): block is Anthropic.ToolUseBlock => block.type === "tool_use"
      );

      if (toolUseBlocks.length > 0) {
        // Add assistant message with tool use
        messages.push({ role: "assistant", content: response.content });

        // Process each tool call and build tool results
        const toolResults: Anthropic.ToolResultBlockParam[] = [];
        for (const toolUse of toolUseBlocks) {
          const toolStart = Date.now();
          try {
            const result = await this.handleToolCall(toolUse.name, toolUse.input as Record<string, unknown>);
            const toolElapsed = ((Date.now() - toolStart) / 1000).toFixed(1);
            logger.debug(`[TIMING] Tool ${toolUse.name}: ${toolElapsed}s`);
            allToolCalls.push({
              name: toolUse.name,
              args: toolUse.input as Record<string, unknown>,
              result,
            });
            toolResults.push({
              type: "tool_result",
              tool_use_id: toolUse.id,
              content: JSON.stringify(result),
            });
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            logger.debug(`[TIMING] Tool ${toolUse.name}: FAILED after ${((Date.now() - toolStart) / 1000).toFixed(1)}s`);
            allToolCalls.push({
              name: toolUse.name,
              args: toolUse.input as Record<string, unknown>,
              result: { error: errMsg },
            });
            toolResults.push({
              type: "tool_result",
              tool_use_id: toolUse.id,
              content: JSON.stringify({ error: errMsg }),
              is_error: true,
            });
          }
        }

        messages.push({ role: "user", content: toolResults });
        // Continue loop to get next response after tool results
        continue;
      }

      // If stop reason is end_turn or no tool use, we're done
      continueLoop = false;
    }

    const totalGenElapsed = ((Date.now() - genStart) / 1000).toFixed(1);
    logger.debug(`[TIMING] Total LLM generate: ${totalGenElapsed}s across ${roundTrip} round-trips`);

    // Track cumulative tokens
    this.cumulativeInputTokens += totalInputTokens;
    this.cumulativeOutputTokens += totalOutputTokens;

    // Calculate cost
    const inputCost = (totalInputTokens / 1_000_000) * 3;
    const outputCost = (totalOutputTokens / 1_000_000) * 15;
    const totalCost = inputCost + outputCost;

    logger.tokens(`Input: ${totalInputTokens}, Output: ${totalOutputTokens}, Cost: $${totalCost.toFixed(4)}`);

    // Check if project was built
    let projectBuild: ProjectBuildResult | undefined;
    const finalizeCall = allToolCalls.find((tc) => tc.name === "finalize_project");
    if (finalizeCall && finalizeCall.result) {
      const finalizeResult = finalizeCall.result as {
        success: boolean;
        projectName: string;
        zipPath: string;
        files: string[];
        totalSize: number;
        error?: string;
      };
      const builder = getActiveBuilder();
      if (finalizeResult.success && builder) {
        projectBuild = {
          success: true,
          projectDir: builder.getProjectDir(),
          zipPath: finalizeResult.zipPath,
          files: finalizeResult.files,
          totalSize: finalizeResult.totalSize,
        };
      }
    }

    return {
      text: fullText,
      toolCalls: allToolCalls.length > 0 ? allToolCalls : undefined,
      usage: {
        promptTokens: totalInputTokens,
        completionTokens: totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
      },
      projectBuild,
    };
  }

  private extractText(content: Anthropic.ContentBlock[]): string {
    return content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
  }

  private async compactHistory(
    messages: Anthropic.MessageParam[],
    originalPrompt: string
  ): Promise<string> {
    const beforeTokens = this.cumulativeInputTokens;
    logger.compact(`Compacting history. Before: ~${beforeTokens} tokens`);

    const historyStr = JSON.stringify(messages).substring(0, 100000);

    const compactResponse = await this.createWithRetry({
      model: this.model,
      max_tokens: 4000,
      temperature: 0.3,
      messages: [
        {
          role: "user",
          content: `Summarize this conversation history concisely, preserving:
- Original prompt verbatim
- Decomposed requirements with acceptance criteria
- Every filename and purpose
- What was built vs pending
- All validation scores history
- All issues found
- Full rebuild history
- Full debug history
- Tech stack decisions and reasoning

History:
${historyStr}`,
        },
      ],
    });

    const summary = this.extractText(compactResponse.content);
    logger.compact(`After compaction. Summary length: ${summary.length} chars`);

    return `[COMPACT CONTEXT]:\n${summary}\n\n[ORIGINAL PROMPT]:\n${originalPrompt}`;
  }

  getActiveProjectBuilder(): ProjectBuilder | null {
    return activeProjectBuilder;
  }

  getCumulativeTokens(): { input: number; output: number; cost: number } {
    const inputCost = (this.cumulativeInputTokens / 1_000_000) * 3;
    const outputCost = (this.cumulativeOutputTokens / 1_000_000) * 15;
    return {
      input: this.cumulativeInputTokens,
      output: this.cumulativeOutputTokens,
      cost: inputCost + outputCost,
    };
  }

  resetTokenTracking(): void {
    this.cumulativeInputTokens = 0;
    this.cumulativeOutputTokens = 0;
  }
}

// Export a singleton instance
let llmClientInstance: LLMClient | null = null;

export function getLLMClient(): LLMClient {
  if (!llmClientInstance) {
    llmClientInstance = new LLMClient();
  }
  return llmClientInstance;
}

export default LLMClient;
