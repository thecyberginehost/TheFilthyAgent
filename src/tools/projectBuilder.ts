import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync, statSync } from "fs";
import { join, dirname, basename, extname } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import archiver from "archiver";
import { createWriteStream } from "fs";
import { logger } from "../utils/logger.js";

export interface ProjectFile {
  path: string;
  content: string;
}

export interface ProjectBuildResult {
  success: boolean;
  projectDir: string;
  zipPath: string;
  files: string[];
  totalSize: number;
  error?: string;
}

export class ProjectBuilder {
  private projectDir: string;
  private files: Map<string, string> = new Map();

  constructor(projectName?: string) {
    const name = projectName || `project-${randomUUID().slice(0, 8)}`;
    this.projectDir = join(tmpdir(), "seedstr-builds", name);
    if (existsSync(this.projectDir)) {
      rmSync(this.projectDir, { recursive: true, force: true });
    }
    mkdirSync(this.projectDir, { recursive: true });
    logger.debug(`Created project directory: ${this.projectDir}`);
  }

  addFile(relativePath: string, content: string): void {
    const normalizedPath = relativePath.replace(/\\/g, "/");
    this.files.set(normalizedPath, content);
    const fullPath = join(this.projectDir, normalizedPath);
    const dir = dirname(fullPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(fullPath, content, "utf-8");
    logger.debug(`Added file: ${normalizedPath} (${content.length} bytes)`);
  }

  addFiles(files: ProjectFile[]): void {
    for (const file of files) {
      this.addFile(file.path, file.content);
    }
  }

  getFiles(): string[] {
    return Array.from(this.files.keys());
  }

  getProjectDir(): string {
    return this.projectDir;
  }

  getFileContent(relativePath: string): string | undefined {
    const fullPath = join(this.projectDir, relativePath);
    try {
      return readFileSync(fullPath, "utf-8");
    } catch {
      return this.files.get(relativePath);
    }
  }

  updateFile(relativePath: string, content: string): void {
    this.addFile(relativePath, content);
  }

  async createZip(zipName?: string): Promise<ProjectBuildResult> {
    const name = zipName || `${basename(this.projectDir)}.zip`;
    const zipPath = join(dirname(this.projectDir), name);

    return new Promise((resolve) => {
      try {
        const output = createWriteStream(zipPath);
        const archive = archiver("zip", { zlib: { level: 9 } });

        output.on("close", () => {
          logger.debug(`Created zip: ${zipPath} (${archive.pointer()} bytes)`);
          resolve({
            success: true,
            projectDir: this.projectDir,
            zipPath,
            files: this.getFiles(),
            totalSize: archive.pointer(),
          });
        });

        archive.on("error", (err) => {
          logger.error("Archive error:", err);
          resolve({
            success: false,
            projectDir: this.projectDir,
            zipPath: "",
            files: this.getFiles(),
            totalSize: 0,
            error: err.message,
          });
        });

        archive.pipe(output);
        archive.directory(this.projectDir, false);
        archive.finalize();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        resolve({
          success: false,
          projectDir: this.projectDir,
          zipPath: "",
          files: this.getFiles(),
          totalSize: 0,
          error: message,
        });
      }
    });
  }

  cleanup(): void {
    try {
      if (existsSync(this.projectDir)) {
        rmSync(this.projectDir, { recursive: true, force: true });
      }
    } catch (error) {
      logger.error("Failed to cleanup:", error);
    }
  }
}

// ── Helpers ─────────────────────────────────

function getAllFiles(dir: string, base = ""): string[] {
  const results: string[] = [];
  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const relativePath = base ? `${base}/${entry}` : entry;
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        results.push(...getAllFiles(fullPath, relativePath));
      } else {
        results.push(relativePath);
      }
    }
  } catch {
    // ignore
  }
  return results;
}

// ── Acorn JS syntax check (the only safety net) ──

function acornSyntaxCheck(projectDir: string): { file: string; error: string }[] {
  const errors: { file: string; error: string }[] = [];
  const jsFiles = getAllFiles(projectDir).filter((f) => f.endsWith(".js"));

  for (const file of jsFiles) {
    try {
      const content = readFileSync(join(projectDir, file), "utf-8");
      const acorn = require("acorn");
      acorn.parse(content, { ecmaVersion: 2022, sourceType: "module" });
    } catch (e: unknown) {
      const err = e as { loc?: { line: number }; message?: string };
      errors.push({
        file,
        error: `Line ${err.loc?.line || 0}: ${err.message || "JS syntax error"}`,
      });
    }
  }

  return errors;
}

// ── Ensure README/CLAUDE.md exist ───────────

function ensureReadme(projectDir: string): void {
  const readmePath = join(projectDir, "README.md");
  if (existsSync(readmePath) && statSync(readmePath).size > 100) return;

  const files = getAllFiles(projectDir);
  const content = `# Project\n\n## Tech Stack\n- HTML5, CSS3, JavaScript\n- Mobile-first responsive design\n\n## Files\n${files.map((f) => `- ${f}`).join("\n")}\n\n## Setup\nOpen index.html in a browser.\n`;
  writeFileSync(readmePath, content, "utf-8");
}


// ── Pipeline (stripped to bare minimum) ─────

export async function runProjectPipeline(
  projectDir: string,
  jobId: string,
  _llm?: unknown
): Promise<void> {
  const pStart = Date.now();
  const ts = () => `${((Date.now() - pStart) / 1000).toFixed(3)}s`;

  logger.build(`[${ts()}] Pipeline start for job ${jobId}`);

  ensureReadme(projectDir);
  logger.build(`[${ts()}] Files on disk: ${getAllFiles(projectDir).join(", ")}`);

  // ONE acorn syntax check on JS files
  const syntaxErrors = acornSyntaxCheck(projectDir);
  if (syntaxErrors.length === 0) {
    logger.build(`[${ts()}] JS syntax: clean`);
  } else {
    for (const err of syntaxErrors) {
      logger.build(`[${ts()}] JS syntax error in ${err.file}: ${err.error}`);
    }
  }

  logger.build(`[${ts()}] Pipeline complete for job ${jobId}`);
}

// ── Exports ─────────────────────────────────

export async function recreateZipFromDir(projectDir: string, zipName: string): Promise<ProjectBuildResult> {
  const zipPath = join(dirname(projectDir), zipName);
  if (existsSync(zipPath)) {
    rmSync(zipPath, { force: true });
  }

  const files = getAllFiles(projectDir);

  return new Promise((resolve) => {
    try {
      const output = createWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 9 } });

      output.on("close", () => {
        resolve({ success: true, projectDir, zipPath, files, totalSize: archive.pointer() });
      });

      archive.on("error", (err) => {
        resolve({ success: false, projectDir, zipPath: "", files, totalSize: 0, error: err.message });
      });

      archive.pipe(output);
      archive.directory(projectDir, false);
      archive.finalize();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      resolve({ success: false, projectDir, zipPath: "", files, totalSize: 0, error: message });
    }
  });
}

export async function buildProject(projectName: string, files: ProjectFile[]): Promise<ProjectBuildResult> {
  const builder = new ProjectBuilder(projectName);
  builder.addFiles(files);
  return builder.createZip();
}

export function getZipBuffer(zipPath: string): Buffer {
  return readFileSync(zipPath);
}

export function cleanupProject(projectDir: string, zipPath?: string): void {
  try {
    if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true });
    if (zipPath && existsSync(zipPath)) rmSync(zipPath, { force: true });
  } catch (error) {
    logger.error("Failed to cleanup:", error);
  }
}

export default ProjectBuilder;
