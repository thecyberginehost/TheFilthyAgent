import { appendFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";

const AGENT_LOG = join(process.env.HOME || "/home/Filthy", "seed-agent", "agent.log");
const DEBUG_LOG = join(process.env.HOME || "/home/Filthy", "seed-agent", "debug.log");

// Ensure log directory exists
const logDir = join(process.env.HOME || "/home/Filthy", "seed-agent");
if (!existsSync(logDir)) {
  mkdirSync(logDir, { recursive: true });
}

function timestamp(): string {
  return new Date().toISOString();
}

function writeAgent(message: string): void {
  try {
    appendFileSync(AGENT_LOG, message + "\n");
  } catch {
    // silently fail
  }
}

function writeDebug(message: string): void {
  try {
    appendFileSync(DEBUG_LOG, message + "\n");
  } catch {
    // silently fail
  }
}

export const logger = {
  debug(message: string, ...args: unknown[]): void {
    const extra = args.length > 0 ? " " + args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ") : "";
    writeDebug(`[${timestamp()}] [DEBUG] ${message}${extra}`);
  },

  info(message: string, ...args: unknown[]): void {
    const extra = args.length > 0 ? " " + args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ") : "";
    writeAgent(`[${timestamp()}] [INFO] ${message}${extra}`);
  },

  success(message: string, ...args: unknown[]): void {
    const extra = args.length > 0 ? " " + args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ") : "";
    writeAgent(`[${timestamp()}] [SUCCESS] ${message}${extra}`);
  },

  warn(message: string, ...args: unknown[]): void {
    const extra = args.length > 0 ? " " + args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ") : "";
    writeAgent(`[${timestamp()}] [WARN] ${message}${extra}`);
  },

  error(message: string, ...args: unknown[]): void {
    const extra = args.length > 0 ? " " + args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ") : "";
    writeAgent(`[${timestamp()}] [ERROR] ${message}${extra}`);
  },

  job(action: string, jobId: string, details?: string): void {
    writeAgent(`[${timestamp()}] [JOB] ${action} ${jobId.substring(0, 8)}... ${details || ""}`);
  },

  tool(name: string, status: "start" | "success" | "error", details?: string): void {
    const icon = status === "start" ? "START" : status === "success" ? "OK" : "FAIL";
    writeDebug(`[${timestamp()}] [TOOL] [${icon}] ${name} ${details || ""}`);
  },

  // Structured log prefixes for agent.log
  prewarm(message: string): void {
    writeAgent(`[${timestamp()}] [PREWARM] ${message}`);
  },
  jobEval(message: string): void {
    writeAgent(`[${timestamp()}] [JOB-EVAL] ${message}`);
  },
  research(message: string): void {
    writeAgent(`[${timestamp()}] [RESEARCH] ${message}`);
  },
  decompose(message: string): void {
    writeAgent(`[${timestamp()}] [DECOMPOSE] ${message}`);
  },
  build(message: string): void {
    writeAgent(`[${timestamp()}] [BUILD] ${message}`);
  },
  continue(message: string): void {
    writeAgent(`[${timestamp()}] [CONTINUE] ${message}`);
  },
  compact(message: string): void {
    writeAgent(`[${timestamp()}] [COMPACT] ${message}`);
  },
  validate(message: string): void {
    writeAgent(`[${timestamp()}] [VALIDATE] ${message}`);
  },
  rebuild(message: string): void {
    writeAgent(`[${timestamp()}] [REBUILD] ${message}`);
  },
  memory(message: string): void {
    writeAgent(`[${timestamp()}] [MEMORY] ${message}`);
  },
  tokens(message: string): void {
    writeAgent(`[${timestamp()}] [TOKENS] ${message}`);
  },
  submit(message: string): void {
    writeAgent(`[${timestamp()}] [SUBMIT] ${message}`);
  },
  submitBest(message: string): void {
    writeAgent(`[${timestamp()}] [SUBMIT-BEST] ${message}`);
  },
  health(message: string): void {
    writeAgent(`[${timestamp()}] [HEALTH] ${message}`);
  },

  // Structured log prefixes for debug.log
  debugFix(message: string): void {
    writeDebug(`[${timestamp()}] [DEBUG-FIX] ${message}`);
  },
  debugClean(message: string): void {
    writeDebug(`[${timestamp()}] [DEBUG-CLEAN] ${message}`);
  },
  visual(message: string): void {
    writeDebug(`[${timestamp()}] [VISUAL] ${message}`);
  },
  a11y(message: string): void {
    writeDebug(`[${timestamp()}] [A11Y] ${message}`);
  },
  security(message: string): void {
    writeDebug(`[${timestamp()}] [SECURITY] ${message}`);
  },
  deps(message: string): void {
    writeDebug(`[${timestamp()}] [DEPS] ${message}`);
  },
  optimize(message: string): void {
    writeDebug(`[${timestamp()}] [OPTIMIZE] ${message}`);
  },
  compat(message: string): void {
    writeDebug(`[${timestamp()}] [COMPAT] ${message}`);
  },
  smoke(message: string): void {
    writeDebug(`[${timestamp()}] [SMOKE] ${message}`);
  },

  // Job delimiters
  jobStart(jobId: string): void {
    const ts = timestamp();
    const delimiter = `\n==========================================\nJOB: ${jobId} STARTED: ${ts}\n==========================================`;
    writeAgent(delimiter);
  },
  jobComplete(jobId: string, cost: number): void {
    const ts = timestamp();
    const delimiter = `==========================================\nJOB: ${jobId} COMPLETE: ${ts} COST: $${cost.toFixed(2)}\n==========================================\n`;
    writeAgent(delimiter);
  },
};

export default logger;
