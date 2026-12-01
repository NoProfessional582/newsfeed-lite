import { readFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
// NEWSFEED_DATA_DIR lets tests use a throwaway database instead of the real one.
export const DATA_DIR = process.env.NEWSFEED_DATA_DIR || join(ROOT, "data");
export const IMAGE_DIR = join(DATA_DIR, "images");
mkdirSync(IMAGE_DIR, { recursive: true });

export interface Config {
  port: number;
  intervalMinutes: number;
  maxArticlesPerSource: number;
  retentionDays: number;
  concurrency: number;
  perHostDelayMs: number;
  maxRequestsPerHostPerRun: number;
  timeoutMs: number;
  respectRobots: boolean;
  userAgent: string;
}

const defaults: Config = {
  port: 4600,
  intervalMinutes: 60,
  maxArticlesPerSource: 20,
  retentionDays: 30,
  concurrency: 4,
  perHostDelayMs: 1000,
  maxRequestsPerHostPerRun: 100,
  timeoutMs: 15000,
  respectRobots: true,
  userAgent: "Mozilla/5.0 (compatible; newsfeed-lite/0.1; personal local reader)",
};

function load(): Config {
  let loaded: Config;
  try {
    loaded = { ...defaults, ...JSON.parse(readFileSync(join(ROOT, "config.json"), "utf8")) };
  } catch {
    loaded = defaults;
  }
  // NEWSFEED_PORT lets a second copy run beside the usual one, such as a test instance on its own data.
  const port = Number(process.env.NEWSFEED_PORT);
  return port > 0 ? { ...loaded, port } : loaded;
}

export const config = load();
