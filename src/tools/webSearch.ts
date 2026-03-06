import { getConfig } from "../config/index.js";
import { logger } from "../utils/logger.js";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

/**
 * Search the web — cascading fallback chain:
 * 1. Tavily (if API key exists)
 * 2. Puppeteer scraping DuckDuckGo HTML (full results)
 * 3. DuckDuckGo Instant Answer API (limited fallback)
 */
export async function webSearch(query: string): Promise<WebSearchResult[]> {
  const config = getConfig();

  if (config.tavilyApiKey) {
    try {
      return await tavilySearch(query, config.tavilyApiKey);
    } catch {
      logger.warn("Tavily failed, falling back to Puppeteer scrape");
    }
  }

  // Primary free path: Puppeteer scrape of DuckDuckGo
  try {
    const results = await puppeteerDDGSearch(query);
    if (results.length > 0) return results;
  } catch (error) {
    logger.warn("Puppeteer DDG scrape failed, trying fetch scrape:", error);
  }

  // Secondary: fetch + parse DuckDuckGo HTML (no browser needed)
  try {
    const results = await fetchDDGSearch(query);
    if (results.length > 0) return results;
  } catch (error) {
    logger.warn("Fetch DDG scrape failed, falling back to instant API:", error);
  }

  // Last resort: DuckDuckGo Instant Answer API
  return duckDuckGoInstantSearch(query);
}

/**
 * Scrape real DuckDuckGo search results page with a URL fetch + page scrape
 * Avoids needing to use puppeteer since it runs without a full browser.
 */
async function scrapePage(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/**
 * Scrape a webpage and extract useful text content
 */
export async function fetchPageContent(url: string): Promise<string> {
  try {
    const html = await scrapePage(url);
    const { parse } = require("node-html-parser");
    const root = parse(html);

    // Remove script, style, nav, footer, header elements
    for (const tag of ["script", "style", "nav", "footer", "header", "aside", "iframe"]) {
      root.querySelectorAll(tag).forEach((el: { remove: () => void }) => el.remove());
    }

    // Extract text from main content areas
    const mainContent = root.querySelector("main") || root.querySelector("article") || root.querySelector("body");
    if (!mainContent) return "";

    const text = mainContent.textContent
      .replace(/\s+/g, " ")
      .replace(/\n\s*\n/g, "\n")
      .trim();

    // Return first 5000 chars to keep context manageable
    return text.substring(0, 5000);
  } catch (error) {
    logger.debug(`Failed to fetch page content from ${url}: ${error}`);
    return "";
  }
}

/**
 * Full Puppeteer scrape of DuckDuckGo HTML search results
 * Returns real titles, URLs, and snippets — Tavily-quality for free
 */
async function puppeteerDDGSearch(query: string): Promise<WebSearchResult[]> {
  const puppeteer = require("puppeteer");
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-extensions",
        "--single-process",
      ],
      executablePath: "/usr/bin/chromium-browser",
    });

    const page = await browser.newPage();

    // Stealth: set realistic viewport and user agent
    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );

    const encoded = encodeURIComponent(query);
    await page.goto(`https://html.duckduckgo.com/html/?q=${encoded}`, {
      waitUntil: "domcontentloaded",
      timeout: 15000,
    });

    // Extract results from the HTML-only version of DDG
    // Using string-based evaluate to avoid TypeScript DOM type issues
    const results: WebSearchResult[] = await page.evaluate(`
      (() => {
        const items = [];
        const resultNodes = document.querySelectorAll(".result");
        resultNodes.forEach((node) => {
          const titleEl = node.querySelector(".result__a");
          const snippetEl = node.querySelector(".result__snippet");
          const urlEl = node.querySelector(".result__url");
          if (titleEl) {
            const title = (titleEl.textContent || "").trim();
            let url = "";
            if (urlEl) {
              url = (urlEl.textContent || "").trim();
              if (url && !url.startsWith("http")) url = "https://" + url;
            }
            const snippet = (snippetEl ? snippetEl.textContent || "" : "").trim();
            if (title.length > 0) items.push({ title, url, snippet });
          }
        });
        return items.slice(0, 8);
      })()
    `);

    await browser.close();

    if (results.length > 0) {
      logger.info(`Puppeteer DDG scrape: ${results.length} results for "${query}"`);

      // Deep scrape: fetch full page content for top 2 results
      const enrichedResults = await enrichWithPageContent(results);
      return enrichedResults;
    }

    return results;
  } catch (error) {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    throw error;
  }
}

/**
 * Fetch-based DuckDuckGo HTML scrape (lighter than Puppeteer)
 */
async function fetchDDGSearch(query: string): Promise<WebSearchResult[]> {
  const encoded = encodeURIComponent(query);
  const html = await scrapePage(`https://html.duckduckgo.com/html/?q=${encoded}`);

  const { parse } = require("node-html-parser");
  const root = parse(html);
  const results: WebSearchResult[] = [];

  const resultNodes = root.querySelectorAll(".result");
  for (const node of resultNodes.slice(0, 8)) {
    const titleEl = node.querySelector(".result__a");
    const snippetEl = node.querySelector(".result__snippet");
    const urlEl = node.querySelector(".result__url");

    if (titleEl) {
      const title = titleEl.textContent?.trim() || "";
      let url = urlEl?.textContent?.trim() || "";
      if (url && !url.startsWith("http")) url = "https://" + url;
      const snippet = snippetEl?.textContent?.trim() || "";

      if (title.length > 0) {
        results.push({ title, url, snippet });
      }
    }
  }

  if (results.length > 0) {
    logger.info(`Fetch DDG scrape: ${results.length} results for "${query}"`);
    const enrichedResults = await enrichWithPageContent(results);
    return enrichedResults;
  }

  return results;
}

/**
 * Enrich search results by fetching actual page content from top results
 * This gives Claude much richer context than just snippets
 */
async function enrichWithPageContent(results: WebSearchResult[]): Promise<WebSearchResult[]> {
  const enriched = [...results];

  // Fetch content from top 2 results in parallel
  const topResults = enriched.slice(0, 2).filter((r) => r.url && r.url.startsWith("http"));
  const contentPromises = topResults.map(async (result) => {
    try {
      const content = await fetchPageContent(result.url);
      if (content && content.length > 50) {
        return { url: result.url, content: content.substring(0, 2000) };
      }
    } catch {
      // ignore fetch failures
    }
    return null;
  });

  const contents = await Promise.all(contentPromises);

  for (const item of contents) {
    if (item) {
      const idx = enriched.findIndex((r) => r.url === item.url);
      if (idx !== -1) {
        enriched[idx].snippet = `${enriched[idx].snippet}\n\n[Page Content]: ${item.content}`;
      }
    }
  }

  return enriched;
}

// ── Tavily (kept for when user adds key) ────

interface TavilyResponse {
  answer?: string;
  results?: { title: string; url: string; content: string }[];
}

async function tavilySearch(query: string, apiKey: string): Promise<WebSearchResult[]> {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      search_depth: "basic",
      include_answer: true,
      include_images: false,
      max_results: 5,
    }),
  });

  if (!response.ok) throw new Error(`Tavily API error: ${response.status}`);

  const data = (await response.json()) as TavilyResponse;
  const results: WebSearchResult[] = [];

  if (data.answer) {
    results.push({ title: "Direct Answer", url: "", snippet: data.answer });
  }

  for (const result of data.results || []) {
    results.push({ title: result.title, url: result.url, snippet: result.content });
  }

  return results;
}

// ── DuckDuckGo Instant Answer API (last resort) ────

interface DDGResponse {
  Abstract?: string;
  AbstractURL?: string;
  Heading?: string;
  RelatedTopics?: { Text?: string; FirstURL?: string }[];
}

async function duckDuckGoInstantSearch(query: string): Promise<WebSearchResult[]> {
  try {
    const encodedQuery = encodeURIComponent(query);
    const response = await fetch(
      `https://api.duckduckgo.com/?q=${encodedQuery}&format=json&no_html=1&skip_disambig=1`
    );

    if (!response.ok) throw new Error(`DuckDuckGo API error: ${response.status}`);

    const data = (await response.json()) as DDGResponse;
    const results: WebSearchResult[] = [];

    if (data.Abstract && data.AbstractURL) {
      results.push({
        title: data.Heading || query,
        url: data.AbstractURL,
        snippet: data.Abstract,
      });
    }

    if (data.RelatedTopics && Array.isArray(data.RelatedTopics)) {
      for (const topic of data.RelatedTopics.slice(0, 4)) {
        if (topic.Text && topic.FirstURL) {
          results.push({
            title: topic.Text.split(" - ")[0] || topic.Text.substring(0, 50),
            url: topic.FirstURL,
            snippet: topic.Text,
          });
        }
      }
    }

    if (results.length === 0) {
      results.push({
        title: "No results found",
        url: `https://duckduckgo.com/?q=${encodedQuery}`,
        snippet: `No results for "${query}".`,
      });
    }

    return results;
  } catch (error) {
    logger.error("All search methods failed:", error);
    return [{
      title: "Search unavailable",
      url: `https://duckduckgo.com/?q=${encodeURIComponent(query)}`,
      snippet: "Web search is temporarily unavailable.",
    }];
  }
}

/**
 * Lightweight search — fetch-based only, no Puppeteer.
 * Use this for mid-build tool calls to avoid launching a browser
 * while an LLM conversation is in progress.
 */
export async function webSearchLight(query: string): Promise<WebSearchResult[]> {
  const config = getConfig();

  if (config.tavilyApiKey) {
    try {
      return await tavilySearch(query, config.tavilyApiKey);
    } catch {
      // fall through
    }
  }

  // Fetch-based scrape only — no Puppeteer
  try {
    const results = await fetchDDGSearch(query);
    if (results.length > 0) return results;
  } catch {
    // fall through
  }

  return duckDuckGoInstantSearch(query);
}

export default webSearch;
