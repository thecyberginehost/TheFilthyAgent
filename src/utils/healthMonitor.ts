import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { execSync } from "child_process";
import { logger } from "./logger.js";

const AGENT_LOG = join(process.env.HOME || "/home/Filthy", "seed-agent", "agent.log");
const MEMORY_PATH = join(process.env.HOME || "/home/Filthy", "seed-agent", "memory.json");

interface HealthState {
  status: "running" | "idle";
  jobsProcessed: number;
  totalTokens: number;
  totalCost: number;
  startTime: number;
}

let healthState: HealthState = {
  status: "idle",
  jobsProcessed: 0,
  totalTokens: 0,
  totalCost: 0,
  startTime: Date.now(),
};

let heartbeatInterval: NodeJS.Timeout | null = null;
let watchdogInterval: NodeJS.Timeout | null = null;

function getMemoryEntryCount(): number {
  try {
    if (existsSync(MEMORY_PATH)) {
      const data = JSON.parse(readFileSync(MEMORY_PATH, "utf-8"));
      return Array.isArray(data) ? data.length : 0;
    }
  } catch {
    // ignore
  }
  return 0;
}

function getUptime(): string {
  try {
    const output = execSync("pm2 jlist 2>/dev/null", { encoding: "utf-8" });
    const procs = JSON.parse(output);
    const agent = procs.find((p: { name: string }) => p.name === "seed-agent");
    if (agent && agent.pm2_env && agent.pm2_env.pm_uptime) {
      const uptimeMs = Date.now() - agent.pm2_env.pm_uptime;
      const hours = Math.floor(uptimeMs / 3600000);
      const minutes = Math.floor((uptimeMs % 3600000) / 60000);
      return `${hours}h ${minutes}m`;
    }
  } catch {
    // pm2 not available or agent not running
  }
  const uptimeMs = Date.now() - healthState.startTime;
  const hours = Math.floor(uptimeMs / 3600000);
  const minutes = Math.floor((uptimeMs % 3600000) / 60000);
  return `${hours}h ${minutes}m`;
}

function heartbeat(): void {
  const memoryCount = getMemoryEntryCount();
  const uptime = getUptime();
  logger.health(
    `Status: ${healthState.status}, Jobs: ${healthState.jobsProcessed}, ` +
    `Tokens: ${healthState.totalTokens}, Cost: $${healthState.totalCost.toFixed(4)}, ` +
    `Memory entries: ${memoryCount}, Uptime: ${uptime}`
  );
}

function watchdog(): void {
  try {
    if (!existsSync(AGENT_LOG)) return;

    const content = readFileSync(AGENT_LOG, "utf-8");
    const lines = content.split("\n").filter(Boolean);

    // Check last activity timestamp
    const now = Date.now();
    let lastActivityTime = 0;
    let recentErrors = 0;
    const tenMinAgo = now - 10 * 60 * 1000;

    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 200); i--) {
      const line = lines[i];
      const tsMatch = line.match(/^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
      if (tsMatch) {
        const lineTime = new Date(tsMatch[1]).getTime();
        if (lastActivityTime === 0) {
          lastActivityTime = lineTime;
        }
        if (lineTime > tenMinAgo && line.includes("[ERROR]")) {
          recentErrors++;
        }
        if (lineTime < tenMinAgo) break;
      }
    }

    // If no activity in 10 minutes, try restart
    if (lastActivityTime > 0 && now - lastActivityTime > 10 * 60 * 1000) {
      logger.health("[HEALTH-RESTART] No activity in 10 minutes, triggering restart");
      try {
        execSync("pm2 restart seed-agent 2>/dev/null");
      } catch {
        // pm2 may not be managing the process
      }
    }

    // High error rate warning
    if (recentErrors > 5) {
      logger.health(`[HEALTH-WARN] High error rate: ${recentErrors} errors in last 10 minutes`);
    }
  } catch {
    // ignore watchdog errors
  }
}

export function updateHealthState(updates: Partial<HealthState>): void {
  Object.assign(healthState, updates);
}

export function startHealthMonitor(): void {
  healthState.startTime = Date.now();
  healthState.status = "running";

  // Heartbeat every 60 seconds
  heartbeatInterval = setInterval(heartbeat, 60 * 1000);

  // Watchdog every 5 minutes
  watchdogInterval = setInterval(watchdog, 5 * 60 * 1000);

  // Initial heartbeat
  heartbeat();
  logger.info("Health monitor started");
}

export function stopHealthMonitor(): void {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (watchdogInterval) {
    clearInterval(watchdogInterval);
    watchdogInterval = null;
  }
  healthState.status = "idle";
}

export default { startHealthMonitor, stopHealthMonitor, updateHealthState };
