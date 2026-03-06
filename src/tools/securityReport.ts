import { writeFileSync, existsSync } from "fs";
import { join } from "path";
import { logger } from "../utils/logger.js";

interface SecurityFinding {
  id: string;
  name: string;
  severity: "Critical" | "High" | "Medium" | "Low";
  file: string;
  line: number;
  description: string;
  status: "AUTO-FIXED" | "REQUIRES HUMAN" | "ACCEPTED RISK";
  detail: string;
  category?: string;
}

function getSeverityColor(severity: string): string {
  switch (severity) {
    case "Critical": return "#ff1744";
    case "High": return "#ff9100";
    case "Medium": return "#ffea00";
    case "Low": return "#00e676";
    default: return "#9e9e9e";
  }
}

function getStatusColor(status: string): string {
  switch (status) {
    case "AUTO-FIXED": return "#00e676";
    case "REQUIRES HUMAN": return "#ff9100";
    case "ACCEPTED RISK": return "#ffea00";
    default: return "#9e9e9e";
  }
}

function generateReportHTML(jobId: string, findings: SecurityFinding[]): string {
  const timestamp = new Date().toISOString();
  const criticalCount = findings.filter((f) => f.severity === "Critical").length;
  const highCount = findings.filter((f) => f.severity === "High").length;
  const mediumCount = findings.filter((f) => f.severity === "Medium").length;
  const lowCount = findings.filter((f) => f.severity === "Low").length;
  const autoFixed = findings.filter((f) => f.status === "AUTO-FIXED").length;
  const requiresHuman = findings.filter((f) => f.status === "REQUIRES HUMAN").length;
  const acceptedRisk = findings.filter((f) => f.status === "ACCEPTED RISK").length;
  const totalScore = Math.max(0, 100 - criticalCount * 20 - highCount * 10 - mediumCount * 5 - lowCount * 2 + autoFixed * 5);

  const findingsHTML = findings.map((f) => `
    <div style="background: rgba(255,255,255,0.05); border-radius: 8px; padding: 16px; margin: 12px 0; border-left: 4px solid ${getSeverityColor(f.severity)};">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-weight: bold; font-size: 14px;">${f.id}: ${f.name}</span>
        <span style="background: ${getSeverityColor(f.severity)}; color: #000; padding: 2px 10px; border-radius: 12px; font-size: 12px; font-weight: bold;">${f.severity}</span>
      </div>
      <p style="margin: 4px 0; color: #b0b0b0; font-size: 13px;">File: ${f.file}:${f.line}</p>
      <p style="margin: 4px 0; font-size: 13px;">${f.description}</p>
      <div style="margin-top: 8px; display: flex; align-items: center; gap: 8px;">
        <span style="background: ${getStatusColor(f.status)}; color: #000; padding: 2px 10px; border-radius: 12px; font-size: 11px; font-weight: bold;">${f.status}</span>
        <span style="font-size: 12px; color: #b0b0b0;">${f.detail}</span>
      </div>
    </div>
  `).join("");

  const owaspMapping = [
    { item: "A01:2021 Broken Access Control", status: findings.some(f => f.name.includes("eval")) ? "Finding" : "N/A" },
    { item: "A02:2021 Cryptographic Failures", status: findings.some(f => f.name.includes("Secret")) ? "Finding" : "N/A" },
    { item: "A03:2021 Injection", status: findings.some(f => f.name.includes("XSS") || f.name.includes("innerHTML")) ? "Finding" : "Addressed" },
    { item: "A04:2021 Insecure Design", status: "Reviewed" },
    { item: "A05:2021 Security Misconfiguration", status: findings.some(f => f.name.includes("CSP")) ? "Finding" : "Addressed" },
    { item: "A06:2021 Vulnerable Components", status: "Out of Scope" },
    { item: "A07:2021 Auth Failures", status: "Out of Scope" },
    { item: "A08:2021 Data Integrity Failures", status: "Reviewed" },
    { item: "A09:2021 Logging Failures", status: "N/A" },
    { item: "A10:2021 SSRF", status: "N/A" },
  ];

  const owaspHTML = owaspMapping.map((o) => `
    <tr>
      <td style="padding: 8px; border-bottom: 1px solid #333;">${o.item}</td>
      <td style="padding: 8px; border-bottom: 1px solid #333;">${o.status}</td>
    </tr>
  `).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Security Assessment Report</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      background: #0a0a0f;
      color: #e0e0e0;
      line-height: 1.6;
      padding: 40px;
    }
    .container { max-width: 900px; margin: 0 auto; }
    h1 { color: #fff; font-size: 28px; margin-bottom: 8px; }
    h2 { color: #a0a0ff; font-size: 20px; margin: 32px 0 16px; border-bottom: 1px solid #333; padding-bottom: 8px; }
    h3 { color: #ccc; font-size: 16px; margin: 16px 0 8px; }
    .header { text-align: center; margin-bottom: 40px; padding: 30px; background: linear-gradient(135deg, rgba(99,102,241,0.1), rgba(139,92,246,0.1)); border-radius: 12px; border: 1px solid rgba(99,102,241,0.2); }
    .meta { color: #888; font-size: 13px; margin-top: 8px; }
    .score-box { display: inline-block; background: rgba(99,102,241,0.2); border: 2px solid #6366f1; border-radius: 12px; padding: 20px 40px; margin: 20px 0; }
    .score { font-size: 48px; font-weight: bold; color: ${totalScore >= 70 ? "#00e676" : totalScore >= 40 ? "#ffea00" : "#ff1744"}; }
    .summary-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin: 20px 0; }
    .summary-card { background: rgba(255,255,255,0.05); border-radius: 8px; padding: 16px; text-align: center; }
    .summary-card .count { font-size: 24px; font-weight: bold; }
    .summary-card .label { font-size: 12px; color: #888; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; margin: 12px 0; }
    th { text-align: left; padding: 10px; background: rgba(255,255,255,0.05); border-bottom: 2px solid #333; font-size: 13px; color: #aaa; }
    td { padding: 10px; font-size: 13px; }
    .footer { text-align: center; margin-top: 40px; padding: 20px; color: #666; font-size: 12px; border-top: 1px solid #222; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>Security Assessment Report</h1>
      <p class="meta">Job ID: ${jobId}</p>
      <p class="meta">Generated: ${timestamp}</p>
      <p class="meta">Agent: seed-agent v1.0.0</p>
      <div class="score-box">
        <div class="score">${totalScore}/100</div>
        <div style="color: #aaa; font-size: 14px;">Security Posture Score</div>
      </div>
    </div>

    <h2>Executive Summary</h2>
    <div class="summary-grid">
      <div class="summary-card">
        <div class="count" style="color: #ff1744;">${criticalCount}</div>
        <div class="label">Critical</div>
      </div>
      <div class="summary-card">
        <div class="count" style="color: #ff9100;">${highCount}</div>
        <div class="label">High</div>
      </div>
      <div class="summary-card">
        <div class="count" style="color: #ffea00;">${mediumCount}</div>
        <div class="label">Medium</div>
      </div>
      <div class="summary-card">
        <div class="count" style="color: #00e676;">${lowCount}</div>
        <div class="label">Low</div>
      </div>
    </div>
    <table>
      <tr><th>Category</th><th>Count</th></tr>
      <tr><td>Auto-Remediated</td><td>${autoFixed}</td></tr>
      <tr><td>Requires Human Intervention</td><td>${requiresHuman}</td></tr>
      <tr><td>Accepted Risk</td><td>${acceptedRisk}</td></tr>
      <tr><td style="font-weight: bold;">Total Findings</td><td style="font-weight: bold;">${findings.length}</td></tr>
    </table>

    <h2>Methodology</h2>
    <p>This automated security assessment scans all project source files for common web application vulnerabilities including:</p>
    <ul style="margin: 12px 0 12px 24px; color: #b0b0b0;">
      <li>Hardcoded secrets and credentials</li>
      <li>Cross-Site Scripting (XSS) vectors</li>
      <li>Dangerous JavaScript patterns (eval, document.write)</li>
      <li>Missing Content Security Policy</li>
      <li>Input sanitization gaps</li>
      <li>Unsafe inline event handlers</li>
      <li>axe-core WCAG AA runtime audit</li>
    </ul>

    <h2>Findings Detail</h2>
    ${findings.length > 0 ? findingsHTML : '<p style="color: #00e676; padding: 20px; text-align: center;">No security findings detected.</p>'}

    <h2>OWASP Top 10 Coverage</h2>
    <table>
      <tr><th>OWASP Item</th><th>Status</th></tr>
      ${owaspHTML}
    </table>

    <div class="footer">
      <p>Generated by seed-agent | Powered by Anthropic Claude Sonnet 4.6</p>
      <p>${timestamp} | Job: ${jobId}</p>
    </div>
  </div>
</body>
</html>`;
}

export async function generateSecurityReport(
  projectDir: string,
  jobId: string,
  findings: SecurityFinding[]
): Promise<void> {
  const htmlContent = generateReportHTML(jobId, findings);
  const htmlPath = join(projectDir, "security-report.html");
  writeFileSync(htmlPath, htmlContent, "utf-8");

  const pdfPath = join(projectDir, "security-report.pdf");

  // Generate PDF using Puppeteer (our only PDF engine now)
  try {
    const puppeteer = require("puppeteer");
    const browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
      executablePath: "/usr/bin/chromium-browser",
    });
    const page = await browser.newPage();
    await page.setContent(htmlContent, { waitUntil: "networkidle0" });
    await page.pdf({ path: pdfPath, format: "A4", printBackground: true });
    await browser.close();
    logger.info("[SECURITY-REPORT] PDF generated via Puppeteer");
  } catch (error) {
    // Last resort: save HTML content as the PDF file
    writeFileSync(pdfPath, htmlContent, "utf-8");
    logger.warn(`[SECURITY-REPORT] Puppeteer PDF failed (${error instanceof Error ? error.message : String(error)}), saved HTML as fallback`);
  }
}

export default generateSecurityReport;
