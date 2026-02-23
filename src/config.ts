import path from 'path';

import { readEnvFile } from './env.js';

// Read config values from .env (falls back to process.env).
// Secrets are NOT read here — they stay on disk and are loaded only
// where needed (container-runner.ts) to avoid leaking to child processes.
const envConfig = readEnvFile([
  'ASSISTANT_NAME',
  'ASSISTANT_HAS_OWN_NUMBER',
  'NANOCLAW_CHANNEL',
  'FEISHU_APP_ID',
  'FEISHU_APP_SECRET',
  'FEISHU_REACTION_GET',
  'FEISHU_REACTION_WORK',
  'FEISHU_REACTION_DONE',
  'TELEGRAM_BOT_TOKEN',
  'NANOCLAW_WEB_UI_ENABLED',
  'NANOCLAW_WEB_UI_HOST',
  'NANOCLAW_WEB_UI_PORT',
  'MODEL_BLOCKLIST',
  'MODEL_COST_GUARD_MODELS',
  'MODEL_COST_GUARD_THRESHOLD',
  'MODEL_COST_GUARD_MARGIN',
  'MODEL_COST_GUARD_MODEL_RESERVES',
  'MODEL_COST_GUARD_DYNAMIC_LOOKBACK',
  'MODEL_COST_GUARD_DYNAMIC_QUANTILE',
  'MODEL_COST_GUARD_DYNAMIC_MULTIPLIER',
  'CONTAINER_CPUS',
  'CONTAINER_MEMORY',
  'CONTAINER_PIDS_LIMIT',
]);

export const ASSISTANT_NAME =
  process.env.ASSISTANT_NAME || envConfig.ASSISTANT_NAME || 'Andy';
export const ASSISTANT_HAS_OWN_NUMBER =
  (process.env.ASSISTANT_HAS_OWN_NUMBER || envConfig.ASSISTANT_HAS_OWN_NUMBER) === 'true';
export const POLL_INTERVAL = 2000;
export const SCHEDULER_POLL_INTERVAL = 60000;

// Absolute paths needed for container mounts
const PROJECT_ROOT = process.cwd();
const HOME_DIR = process.env.HOME || '/Users/user';

// Mount security: allowlist stored OUTSIDE project root, never mounted into containers
export const MOUNT_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'nanoclaw',
  'mount-allowlist.json',
);
export const STORE_DIR = path.resolve(PROJECT_ROOT, 'store');
export const GROUPS_DIR = path.resolve(PROJECT_ROOT, 'groups');
export const DATA_DIR = path.resolve(PROJECT_ROOT, 'data');
export const MAIN_GROUP_FOLDER = 'main';

export const CONTAINER_IMAGE =
  process.env.CONTAINER_IMAGE || 'nanoclaw-agent:latest';
export const CONTAINER_TIMEOUT = parseInt(
  process.env.CONTAINER_TIMEOUT || '1800000',
  10,
);
// Optional resource limits (Docker). Leave unset to disable.
export const CONTAINER_CPUS = process.env.CONTAINER_CPUS || envConfig.CONTAINER_CPUS || undefined;
export const CONTAINER_MEMORY = process.env.CONTAINER_MEMORY || envConfig.CONTAINER_MEMORY || undefined;
export const CONTAINER_PIDS_LIMIT = Math.max(
  0,
  parseInt(process.env.CONTAINER_PIDS_LIMIT || envConfig.CONTAINER_PIDS_LIMIT || '0', 10) || 0,
);
export const CONTAINER_MAX_OUTPUT_SIZE = parseInt(
  process.env.CONTAINER_MAX_OUTPUT_SIZE || '10485760',
  10,
); // 10MB default
export const IPC_POLL_INTERVAL = 1000;
export const IDLE_TIMEOUT = parseInt(
  process.env.IDLE_TIMEOUT || '1800000',
  10,
); // 30min default — how long to keep container alive after last result
export const MAX_CONCURRENT_CONTAINERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_CONTAINERS || '5', 10) || 5,
);

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const TRIGGER_PATTERN = new RegExp(
  `^@${escapeRegex(ASSISTANT_NAME)}\\b`,
  'i',
);

// Timezone for scheduled tasks (cron expressions, etc.)
// Uses system timezone by default
export const TIMEZONE =
  process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

// Channel configuration
export const NANOCLAW_CHANNEL = process.env.NANOCLAW_CHANNEL || envConfig.NANOCLAW_CHANNEL || 'whatsapp';
export const FEISHU_APP_ID = process.env.FEISHU_APP_ID || envConfig.FEISHU_APP_ID;
export const FEISHU_APP_SECRET = process.env.FEISHU_APP_SECRET || envConfig.FEISHU_APP_SECRET;
// Message reactions (emoji_type). See Feishu docs: message-reaction create.
const FEISHU_REACTION_ALIASES: Record<string, string> = {
  get: 'Get',
  '已收到': 'Get',
  glance: 'GLANCE',
  ack: 'GLANCE',
  received: 'Get',
  work: 'STRIVE',
  working: 'STRIVE',
  onit: 'OnIt',
  '处理中': 'OnIt',
  typing: 'Typing',
  strive: 'STRIVE',
  jiayi: 'JIAYI',
  done: 'DONE',
  finish: 'DONE',
  finished: 'DONE',
  complete: 'DONE',
  completed: 'DONE',
  '收到': 'Get',
  '已阅': 'GLANCE',
  '奋斗': 'STRIVE',
  '加油': 'STRIVE',
  '完成': 'DONE',
};

function normalizeFeishuReactionEmoji(
  raw: string | undefined,
  fallback: string,
): string {
  const value = raw?.trim();
  if (!value) return fallback;

  const alias = FEISHU_REACTION_ALIASES[value.toLowerCase()];
  if (alias) return alias;

  // Keep caller-provided emoji_type as-is because Feishu has mixed-case values
  // (e.g. Get, OnIt, Typing) besides all-caps ones.
  return value;
}

export const FEISHU_REACTION_GET =
  normalizeFeishuReactionEmoji(
    process.env.FEISHU_REACTION_GET || envConfig.FEISHU_REACTION_GET,
    'Get',
  );
export const FEISHU_REACTION_WORK =
  normalizeFeishuReactionEmoji(
    process.env.FEISHU_REACTION_WORK || envConfig.FEISHU_REACTION_WORK,
    'STRIVE',
  );
export const FEISHU_REACTION_DONE =
  normalizeFeishuReactionEmoji(
    process.env.FEISHU_REACTION_DONE || envConfig.FEISHU_REACTION_DONE,
    'DONE',
  );
export const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || envConfig.TELEGRAM_BOT_TOKEN;

function parseCsvSet(raw: string | undefined): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(raw || '', 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(raw || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseBoundedFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = parseFloat(raw || '');
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function parseModelReserveMap(
  raw: string | undefined,
  fallback: Record<string, number>,
): Record<string, number> {
  // Undefined means no override, keep defaults. Empty string explicitly disables defaults.
  if (raw === undefined) return { ...fallback };
  if (!raw.trim()) return {};

  const parsed: Record<string, number> = {};
  for (const entry of raw.split(',')) {
    const [patternRaw, reserveRaw] = entry.split('=');
    const pattern = (patternRaw || '').trim();
    const reserve = parseInt((reserveRaw || '').trim(), 10);
    if (!pattern || !Number.isFinite(reserve) || reserve <= 0) continue;
    parsed[pattern] = reserve;
  }
  return parsed;
}

// Optional model policy controls (passed into container agent-runner).
export const MODEL_BLOCKLIST = parseCsvSet(
  process.env.MODEL_BLOCKLIST || envConfig.MODEL_BLOCKLIST,
);
export const MODEL_COST_GUARD_MODELS = parseCsvSet(
  process.env.MODEL_COST_GUARD_MODELS || envConfig.MODEL_COST_GUARD_MODELS,
);
export const MODEL_COST_GUARD_THRESHOLD = parseNonNegativeInt(
  process.env.MODEL_COST_GUARD_THRESHOLD || envConfig.MODEL_COST_GUARD_THRESHOLD,
  125000,
);
export const MODEL_COST_GUARD_MARGIN = parseNonNegativeInt(
  process.env.MODEL_COST_GUARD_MARGIN || envConfig.MODEL_COST_GUARD_MARGIN,
  10000,
);
const DEFAULT_MODEL_COST_GUARD_MODEL_RESERVES: Record<string, number> = {
  'claude-opus-4-6': 40000,
  'claude-opus-4-5': 40000,
  'claude-sonnet-4-5-20250929': 30000,
  'claude-sonnet-4-5': 30000,
  'claude-sonnet-4': 25000,
};
export const MODEL_COST_GUARD_MODEL_RESERVES = parseModelReserveMap(
  process.env.MODEL_COST_GUARD_MODEL_RESERVES ?? envConfig.MODEL_COST_GUARD_MODEL_RESERVES,
  DEFAULT_MODEL_COST_GUARD_MODEL_RESERVES,
);
export const MODEL_COST_GUARD_DYNAMIC_LOOKBACK = parsePositiveInt(
  process.env.MODEL_COST_GUARD_DYNAMIC_LOOKBACK ?? envConfig.MODEL_COST_GUARD_DYNAMIC_LOOKBACK,
  6,
);
export const MODEL_COST_GUARD_DYNAMIC_QUANTILE = parseBoundedFloat(
  process.env.MODEL_COST_GUARD_DYNAMIC_QUANTILE ?? envConfig.MODEL_COST_GUARD_DYNAMIC_QUANTILE,
  0.9,
  0.5,
  1.0,
);
export const MODEL_COST_GUARD_DYNAMIC_MULTIPLIER = parseBoundedFloat(
  process.env.MODEL_COST_GUARD_DYNAMIC_MULTIPLIER ?? envConfig.MODEL_COST_GUARD_DYNAMIC_MULTIPLIER,
  1.15,
  1.0,
  3.0,
);

// Optional local monitor UI (HTTP) for observing chat flow.
// Binds to localhost by default for safety.
export const NANOCLAW_WEB_UI_ENABLED =
  (process.env.NANOCLAW_WEB_UI_ENABLED || envConfig.NANOCLAW_WEB_UI_ENABLED || 'true') !== 'false';
export const NANOCLAW_WEB_UI_HOST =
  process.env.NANOCLAW_WEB_UI_HOST || envConfig.NANOCLAW_WEB_UI_HOST || '127.0.0.1';
export const NANOCLAW_WEB_UI_PORT = parseInt(
  process.env.NANOCLAW_WEB_UI_PORT || envConfig.NANOCLAW_WEB_UI_PORT || '3766',
  10,
);
