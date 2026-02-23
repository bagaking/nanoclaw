/**
 * NanoClaw Agent Runner
 * Runs inside a container, receives config via stdin, outputs result to stdout
 *
 * Input protocol:
 *   Stdin: Full ContainerInput JSON (read until EOF, like before)
 *   IPC:   Follow-up messages written as JSON files to /workspace/ipc/input/
 *          Files: {type:"message", text:"..."}.json — polled and consumed
 *          Sentinel: /workspace/ipc/input/_close — signals session end
 *
 * Stdout protocol:
 *   Each result is wrapped in OUTPUT_START_MARKER / OUTPUT_END_MARKER pairs.
 *   Multiple results may be emitted (one per agent teams result).
 *   Final marker after loop ends signals completion.
 */

import fs from 'fs';
import path from 'path';
import { query, HookCallback, PreCompactHookInput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { fileURLToPath } from 'url';

interface ContainerInput {
  prompt: string;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
  assistantName?: string;
  modelPolicy?: {
    blockedModels?: string[];
    costGuardModels?: string[];
    costGuardThreshold?: number;
    costGuardMargin?: number;
    costGuardModelReserves?: Record<string, number>;
    costGuardDynamicLookback?: number;
    costGuardDynamicQuantile?: number;
    costGuardDynamicMultiplier?: number;
  };
  secrets?: Record<string, string>;
}

interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
}

interface SessionEntry {
  sessionId: string;
  fullPath: string;
  summary: string;
  firstPrompt: string;
}

interface SessionsIndex {
  entries: SessionEntry[];
}

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
}

const IPC_INPUT_DIR = '/workspace/ipc/input';
const IPC_INPUT_CLOSE_SENTINEL = path.join(IPC_INPUT_DIR, '_close');
const IPC_POLL_MS = 500;

/**
 * Push-based async iterable for streaming user messages to the SDK.
 * Keeps the iterable alive until end() is called, preventing isSingleUserTurn.
 */
class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(text: string): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>(r => { this.waiting = r; });
      this.waiting = null;
    }
  }
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';
const DELIVERABLE_INLINE_CHAR_LIMIT = 6000;
const DELIVERABLE_PREVIEW_CHAR_LIMIT = 400;
const DELIVERABLE_DIR = '/workspace/group/artifacts/deliverables';

function writeOutput(output: ContainerOutput): void {
  console.log(OUTPUT_START_MARKER);
  console.log(JSON.stringify(output));
  console.log(OUTPUT_END_MARKER);
}

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  webSearchRequests: number;
  totalTokens: number;
  costUSD?: number;
}

interface ModelPolicy {
  blockedPatterns: string[];
  costGuardPatterns: string[];
  costGuardThreshold: number;
  costGuardMargin: number;
  costGuardReserveRules: ModelReserveRule[];
  costGuardDynamicLookback: number;
  costGuardDynamicQuantile: number;
  costGuardDynamicMultiplier: number;
}

interface ModelReserveRule {
  pattern: string;
  reserve: number;
}

interface GuardReserve {
  modelReserve: number;
  staticReserve: number;
}

interface RolloverSummary {
  mode: 'preflight' | 'postflight';
  reason: string;
  modelName: string;
  billedTokens: number;
  threshold: number;
  baseMargin: number;
  modelReserve: number;
  staticReserve: number;
  dynamicReserve: number;
  limit: number;
  recentQueryBilledTokens: number[];
  predictedNextQueryTokens?: number;
}

interface QueryStats {
  billedTokens: number;
  modelName?: string;
  lastResultText?: string;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeModelPattern(raw: string): string {
  return raw.trim().toLowerCase();
}

function parseModelPatterns(values: string[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  return Array.from(
    new Set(
      values
        .map((v) => normalizeModelPattern(v))
        .filter(Boolean),
    ),
  );
}

function normalizeModelName(raw: string | undefined): string {
  return (raw || '').trim().toLowerCase();
}

function modelMatchesPattern(modelName: string, pattern: string): boolean {
  if (!pattern) return false;
  if (pattern.endsWith('*')) {
    return modelName.startsWith(pattern.slice(0, -1));
  }
  return modelName === pattern;
}

function isModelMatched(modelName: string, patterns: string[]): boolean {
  if (!modelName || patterns.length === 0) return false;
  return patterns.some((pattern) => modelMatchesPattern(modelName, pattern));
}

function billedTokensFromUsage(usage: UsageSummary | undefined): number {
  if (!usage) return 0;
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens
  );
}

const DEFAULT_COST_GUARD_RESERVE_RULES: ModelReserveRule[] = [
  { pattern: 'claude-opus-4-6', reserve: 40000 },
  { pattern: 'claude-opus-4-5', reserve: 40000 },
  { pattern: 'claude-sonnet-4-5-20250929', reserve: 30000 },
  { pattern: 'claude-sonnet-4-5', reserve: 30000 },
  { pattern: 'claude-sonnet-4', reserve: 25000 },
];

function parseModelReserveRules(
  raw: Record<string, number> | undefined,
): ModelReserveRule[] {
  if (!raw || typeof raw !== 'object') {
    return [...DEFAULT_COST_GUARD_RESERVE_RULES];
  }
  const map = new Map<string, number>();
  for (const [patternRaw, reserveRaw] of Object.entries(raw)) {
    const pattern = normalizeModelPattern(patternRaw);
    const reserve = Number.isFinite(reserveRaw) ? Math.floor(reserveRaw) : 0;
    if (!pattern || reserve <= 0) continue;
    const prev = map.get(pattern) || 0;
    if (reserve > prev) map.set(pattern, reserve);
  }
  return Array.from(map.entries()).map(([pattern, reserve]) => ({ pattern, reserve }));
}

function percentile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  if (values.length === 1) return values[0];
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(1, q));
  const index = clamped * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  const ratio = index - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * ratio;
}

function computeGuardReserve(modelName: string, modelPolicy: ModelPolicy): GuardReserve {
  let modelReserve = 0;
  for (const rule of modelPolicy.costGuardReserveRules) {
    if (modelMatchesPattern(modelName, rule.pattern)) {
      modelReserve = Math.max(modelReserve, rule.reserve);
    }
  }
  return {
    modelReserve,
    staticReserve: Math.max(modelPolicy.costGuardMargin, modelReserve),
  };
}

function estimateDynamicReserve(
  modelPolicy: ModelPolicy,
  staticReserve: number,
  recentQueryBilledTokens: number[],
): { dynamicReserve: number; predictedNextQueryTokens?: number } {
  const lookback = Math.max(1, Math.floor(modelPolicy.costGuardDynamicLookback));
  const history = recentQueryBilledTokens
    .slice(-lookback)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (history.length === 0) {
    return { dynamicReserve: staticReserve };
  }
  const projected = Math.ceil(
    percentile(history, modelPolicy.costGuardDynamicQuantile) *
      modelPolicy.costGuardDynamicMultiplier,
  );
  return {
    dynamicReserve: Math.max(staticReserve, projected),
    predictedNextQueryTokens: projected,
  };
}

function buildModelPolicy(input: ContainerInput): ModelPolicy {
  const raw = input.modelPolicy;
  return {
    blockedPatterns: parseModelPatterns(raw?.blockedModels),
    costGuardPatterns: parseModelPatterns(raw?.costGuardModels),
    costGuardThreshold:
      typeof raw?.costGuardThreshold === 'number' && raw.costGuardThreshold > 0
        ? Math.floor(raw.costGuardThreshold)
        : 125000,
    costGuardMargin:
      typeof raw?.costGuardMargin === 'number' && raw.costGuardMargin >= 0
        ? Math.floor(raw.costGuardMargin)
        : 10000,
    costGuardReserveRules: parseModelReserveRules(raw?.costGuardModelReserves),
    costGuardDynamicLookback:
      typeof raw?.costGuardDynamicLookback === 'number' && raw.costGuardDynamicLookback > 0
        ? Math.floor(raw.costGuardDynamicLookback)
        : 6,
    costGuardDynamicQuantile:
      typeof raw?.costGuardDynamicQuantile === 'number' &&
      raw.costGuardDynamicQuantile >= 0.5 &&
      raw.costGuardDynamicQuantile <= 1
        ? raw.costGuardDynamicQuantile
        : 0.9,
    costGuardDynamicMultiplier:
      typeof raw?.costGuardDynamicMultiplier === 'number' &&
      raw.costGuardDynamicMultiplier >= 1 &&
      raw.costGuardDynamicMultiplier <= 3
        ? raw.costGuardDynamicMultiplier
        : 1.15,
  };
}

function writeRolloverMemoryNote(
  summary: RolloverSummary,
  lastResultText: string | undefined,
): string | null {
  try {
    const memoryDir = '/workspace/group/memory/rollovers';
    fs.mkdirSync(memoryDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(memoryDir, `rollover-${stamp}.md`);
    const lines = [
      '# Session Rollover',
      '',
      `- time: ${new Date().toISOString()}`,
      `- trigger_mode: ${summary.mode}`,
      `- trigger_reason: ${summary.reason}`,
      `- model: ${summary.modelName || 'unknown'}`,
      `- billed_tokens: ${summary.billedTokens}`,
      `- threshold: ${summary.threshold}`,
      `- base_margin: ${summary.baseMargin}`,
      `- model_reserve: ${summary.modelReserve}`,
      `- static_reserve: ${summary.staticReserve}`,
      `- dynamic_reserve: ${summary.dynamicReserve}`,
      `- limit: ${summary.limit}`,
      summary.predictedNextQueryTokens !== undefined
        ? `- predicted_next_query_tokens: ${summary.predictedNextQueryTokens}`
        : '- predicted_next_query_tokens: n/a',
      summary.recentQueryBilledTokens.length > 0
        ? `- recent_query_billed_tokens: ${summary.recentQueryBilledTokens.join(', ')}`
        : '- recent_query_billed_tokens: n/a',
      '',
      '## Summary',
      'Session rotated proactively to avoid entering the high-cost token tier.',
      '',
      '## Memory',
      '- Preserve task continuity from this note and conversations history before taking new actions.',
      '- Reuse completed findings; do not repeat expensive exploratory steps unless the user asks for a retry.',
      '',
      '## Evolution',
      '- Keep the next response concise and action-first.',
      '- Batch related tool calls when possible to reduce round trips and token burn.',
      '- Ask for one critical clarification only if it unblocks a concrete next action.',
      '',
      '## Compact',
      '- Treat this rollover note as compacted handoff memory for the new session.',
      '- Read this file first, then continue the same user objective without restating the entire history.',
      '',
      '## Last Result Snippet',
      '',
      lastResultText ? lastResultText.slice(0, 2000) : '(none)',
      '',
    ];
    fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');
    return filePath;
  } catch (err) {
    log(`Failed to write rollover memory note: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function buildRolloverPrefix(summary: RolloverSummary, notePath: string | null): string {
  const base = [
    '[SYSTEM NOTICE]',
    `Previous session was proactively rotated by cost guard (${summary.modelName}, mode=${summary.mode}, billed=${summary.billedTokens}, threshold=${summary.threshold}, reserve=${summary.dynamicReserve}).`,
    notePath
      ? `Read rollover handoff first: ${notePath}`
      : 'Read recent memory/conversation files first to preserve continuity.',
    'Before replying, run this compact handoff checklist:',
    '1) Summary: produce a concise 3-5 bullet recap for yourself.',
    '2) Memory: preserve any durable facts discovered next.',
    '3) Evolution: pick one efficiency improvement for this run.',
    '4) Compact: avoid repeating prior context unless required.',
    'Then continue handling the same user objective normally.',
    '',
  ];
  return base.join('\n');
}

function resetSessionGuardState(): {
  sessionId: undefined;
  resumeAt: undefined;
  sessionBilledTokens: number;
  sessionModelName: string;
  sessionLastResultText: undefined;
  sessionQueryBilledTokens: number[];
} {
  return {
    sessionId: undefined,
    resumeAt: undefined,
    sessionBilledTokens: 0,
    sessionModelName: '',
    sessionLastResultText: undefined,
    sessionQueryBilledTokens: [],
  };
}

interface ContentStats {
  textChars: number;
  totalBlocks: number;
  textBlocks: number;
  toolUseBlocks: number;
  toolResultBlocks: number;
  imageBlocks: number;
  otherBlocks: number;
}

function summarizeContentStats(content: unknown): ContentStats {
  if (typeof content === 'string') {
    return {
      textChars: content.length,
      totalBlocks: 1,
      textBlocks: 1,
      toolUseBlocks: 0,
      toolResultBlocks: 0,
      imageBlocks: 0,
      otherBlocks: 0,
    };
  }
  if (!Array.isArray(content)) {
    return {
      textChars: 0,
      totalBlocks: 0,
      textBlocks: 0,
      toolUseBlocks: 0,
      toolResultBlocks: 0,
      imageBlocks: 0,
      otherBlocks: 0,
    };
  }

  let textChars = 0;
  let totalBlocks = 0;
  let textBlocks = 0;
  let toolUseBlocks = 0;
  let toolResultBlocks = 0;
  let imageBlocks = 0;
  let otherBlocks = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    totalBlocks += 1;
    const record = block as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : '';
    if (type === 'text' && typeof record.text === 'string') {
      textBlocks += 1;
      textChars += record.text.length;
    }
    if (type === 'tool_use') {
      toolUseBlocks += 1;
    }
    if (type === 'tool_result') {
      toolResultBlocks += 1;
    }
    if (type === 'image') {
      imageBlocks += 1;
    }
    if (type !== 'text' && type !== 'tool_use' && type !== 'tool_result' && type !== 'image') {
      otherBlocks += 1;
    }
  }
  return {
    textChars,
    totalBlocks,
    textBlocks,
    toolUseBlocks,
    toolResultBlocks,
    imageBlocks,
    otherBlocks,
  };
}

function sanitizePreview(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim();
}

function previewFromContent(content: unknown, maxChars = 1000): string {
  if (typeof content === 'string') {
    return sanitizePreview(content).slice(0, maxChars);
  }
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') {
      const cleaned = sanitizePreview(record.text);
      if (cleaned) parts.push(cleaned);
    }
  }

  return parts.join(' ').slice(0, maxChars);
}

function normalizePositiveIntEnv(value: string | undefined): string | undefined {
  const parsed = parseInt((value || '').trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return String(parsed);
}

function maybeOffloadLargeResult(
  text: string,
  modelName: string | undefined,
): { resultText: string; deliverablePath?: string } {
  if (text.length <= DELIVERABLE_INLINE_CHAR_LIMIT) {
    return { resultText: text };
  }

  try {
    fs.mkdirSync(DELIVERABLE_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = Math.random().toString(36).slice(2, 8);
    const id = `dlv-${stamp}-${suffix}`;
    const filename = `${id}.md`;
    const filePath = path.join(DELIVERABLE_DIR, filename);
    const indexPath = path.join(DELIVERABLE_DIR, 'index.jsonl');
    const createdAt = new Date().toISOString();
    const preview = sanitizePreview(text).slice(0, DELIVERABLE_PREVIEW_CHAR_LIMIT);

    const deliverableBody = [
      '# Deliverable',
      '',
      `- id: ${id}`,
      `- created_at: ${createdAt}`,
      `- model: ${modelName || 'unknown'}`,
      `- chars: ${text.length}`,
      '',
      '## Content',
      '',
      text,
      '',
    ].join('\n');
    fs.writeFileSync(filePath, deliverableBody, 'utf-8');

    const indexEntry = {
      id,
      createdAt,
      path: filePath,
      chars: text.length,
      model: modelName || 'unknown',
    };
    fs.appendFileSync(indexPath, `${JSON.stringify(indexEntry)}\n`, 'utf-8');

    const inline = [
      '[DELIVERABLE]',
      'Large result was saved to keep chat concise.',
      `- id: ${id}`,
      `- path: ${filePath}`,
      `- chars: ${text.length}`,
      '',
      'Preview:',
      preview || '(empty)',
    ].join('\n');
    return { resultText: inline, deliverablePath: filePath };
  } catch (err) {
    log(`Failed to write deliverable output: ${err instanceof Error ? err.message : String(err)}`);
    return { resultText: text };
  }
}

function extractUsage(candidate: unknown): UsageSummary | undefined {
  if (!candidate || typeof candidate !== 'object') return undefined;
  const usage = candidate as Record<string, unknown>;
  const inputTokens = toNumber(usage.inputTokens);
  const outputTokens = toNumber(usage.outputTokens);
  const cacheReadInputTokens = toNumber(usage.cacheReadInputTokens);
  const cacheCreationInputTokens = toNumber(usage.cacheCreationInputTokens);
  const webSearchRequests = toNumber(usage.webSearchRequests);
  const totalTokens =
    inputTokens +
    outputTokens +
    cacheReadInputTokens +
    cacheCreationInputTokens;

  if (
    totalTokens === 0 &&
    webSearchRequests === 0 &&
    !('inputTokens' in usage) &&
    !('outputTokens' in usage)
  ) {
    return undefined;
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
    webSearchRequests,
    totalTokens,
    costUSD: typeof usage.costUSD === 'number'
      ? usage.costUSD
      : typeof usage.total_cost_usd === 'number'
        ? usage.total_cost_usd
        : undefined,
  };
}

function findMessageUsage(message: unknown): UsageSummary | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const record = message as Record<string, unknown>;
  const usage =
    extractUsage(record.usage) ||
    extractUsage(record.modelUsage) ||
    extractUsage(record.resultUsage) ||
    extractUsage(record.metrics) ||
    extractUsage(record.token_usage);
  if (!usage) return undefined;
  if (usage.costUSD === undefined && typeof record.total_cost_usd === 'number') {
    usage.costUSD = record.total_cost_usd;
  }
  return usage;
}

function formatUsageInline(usage: UsageSummary): string {
  const cost = usage.costUSD !== undefined ? `, cost=$${usage.costUSD.toFixed(4)}` : '';
  return `in=${usage.inputTokens}, out=${usage.outputTokens}, cache_r=${usage.cacheReadInputTokens}, cache_w=${usage.cacheCreationInputTokens}, total=${usage.totalTokens}, web=${usage.webSearchRequests}${cost}`;
}

function summarizeMessage(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const record = message as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : '';

  if (type === 'assistant') {
    const contentStats = summarizeContentStats((record.message as { content?: unknown } | undefined)?.content);
    const assistantUuid = typeof record.uuid === 'string' ? ` uuid=${record.uuid}` : '';
    return `assistant(text_chars=${contentStats.textChars}, text_blocks=${contentStats.textBlocks}, tool_calls=${contentStats.toolUseBlocks}, tool_results=${contentStats.toolResultBlocks}, images=${contentStats.imageBlocks}, other_blocks=${contentStats.otherBlocks}, total_blocks=${contentStats.totalBlocks})${assistantUuid}`;
  }

  if (type === 'user') {
    const contentStats = summarizeContentStats((record.message as { content?: unknown } | undefined)?.content);
    let sourceHint = '';
    if (contentStats.textChars === 0 && contentStats.toolResultBlocks > 0) {
      sourceHint = ', source=tool_result_only';
    } else if (contentStats.textChars === 0 && contentStats.toolUseBlocks > 0) {
      sourceHint = ', source=tool_call_only';
    }
    return `user(text_chars=${contentStats.textChars}, text_blocks=${contentStats.textBlocks}, tool_calls=${contentStats.toolUseBlocks}, tool_results=${contentStats.toolResultBlocks}, images=${contentStats.imageBlocks}, other_blocks=${contentStats.otherBlocks}, total_blocks=${contentStats.totalBlocks}${sourceHint})`;
  }

  if (type === 'result') {
    const subtype = typeof record.subtype === 'string' ? record.subtype : 'unknown';
    const resultText = typeof record.result === 'string' ? record.result : '';
    const resultLen = resultText.length;
    return `result(subtype=${subtype}, text_chars=${resultLen})`;
  }

  if (type === 'system') {
    const subtype = typeof record.subtype === 'string' ? record.subtype : 'unknown';
    return `system(subtype=${subtype})`;
  }

  return '';
}

function getMessagePreview(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const record = message as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : '';

  if (type === 'assistant' || type === 'user') {
    return previewFromContent((record.message as { content?: unknown } | undefined)?.content);
  }
  if (type === 'result' && typeof record.result === 'string') {
    return sanitizePreview(record.result).slice(0, 1000);
  }

  return '';
}

function getSessionSummary(sessionId: string, transcriptPath: string): string | null {
  const projectDir = path.dirname(transcriptPath);
  const indexPath = path.join(projectDir, 'sessions-index.json');

  if (!fs.existsSync(indexPath)) {
    log(`Sessions index not found at ${indexPath}`);
    return null;
  }

  try {
    const index: SessionsIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    const entry = index.entries.find(e => e.sessionId === sessionId);
    if (entry?.summary) {
      return entry.summary;
    }
  } catch (err) {
    log(`Failed to read sessions index: ${err instanceof Error ? err.message : String(err)}`);
  }

  return null;
}

/**
 * Archive the full transcript to conversations/ before compaction.
 */
function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input, _toolUseId, _context) => {
    const preCompact = input as PreCompactHookInput;
    const transcriptPath = preCompact.transcript_path;
    const sessionId = preCompact.session_id;

    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      log('No transcript found for archiving');
      return {};
    }

    try {
      const content = fs.readFileSync(transcriptPath, 'utf-8');
      const messages = parseTranscript(content);

      if (messages.length === 0) {
        log('No messages to archive');
        return {};
      }

      const summary = getSessionSummary(sessionId, transcriptPath);
      const name = summary ? sanitizeFilename(summary) : generateFallbackName();

      const conversationsDir = '/workspace/group/conversations';
      fs.mkdirSync(conversationsDir, { recursive: true });

      const date = new Date().toISOString().split('T')[0];
      const filename = `${date}-${name}.md`;
      const filePath = path.join(conversationsDir, filename);

      const markdown = formatTranscriptMarkdown(messages, summary, assistantName);
      fs.writeFileSync(filePath, markdown);

      log(`Archived conversation to ${filePath}`);
    } catch (err) {
      log(`Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`);
    }

    return {};
  };
}

// Secrets to strip from Bash tool subprocess environments.
// These are needed by claude-code for API auth but should never
// be visible to commands Kit runs.
const SECRET_ENV_VARS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

function createSanitizeBashHook(): HookCallback {
  return async (input, _toolUseId, _context) => {
    const preInput = input as PreToolUseHookInput;
    const command = (preInput.tool_input as { command?: string })?.command;
    if (!command) return {};

    const unsetPrefix = `unset ${SECRET_ENV_VARS.join(' ')} 2>/dev/null; `;
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: {
          ...(preInput.tool_input as Record<string, unknown>),
          command: unsetPrefix + command,
        },
      },
    };
  };
}

function sanitizeFilename(summary: string): string {
  return summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

function generateFallbackName(): string {
  const time = new Date();
  return `conversation-${time.getHours().toString().padStart(2, '0')}${time.getMinutes().toString().padStart(2, '0')}`;
}

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

function parseTranscript(content: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        const text = typeof entry.message.content === 'string'
          ? entry.message.content
          : entry.message.content.map((c: { text?: string }) => c.text || '').join('');
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { text: string }) => c.text);
        const text = textParts.join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {
    }
  }

  return messages;
}

function formatTranscriptMarkdown(messages: ParsedMessage[], title?: string | null, assistantName?: string): string {
  const now = new Date();
  const formatDateTime = (d: Date) => d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });

  const lines: string[] = [];
  lines.push(`# ${title || 'Conversation'}`);
  lines.push('');
  lines.push(`Archived: ${formatDateTime(now)}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : (assistantName || 'Assistant');
    const content = msg.content.length > 2000
      ? msg.content.slice(0, 2000) + '...'
      : msg.content;
    lines.push(`**${sender}**: ${content}`);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Check for _close sentinel.
 */
function shouldClose(): boolean {
  if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
    try { fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL); } catch { /* ignore */ }
    return true;
  }
  return false;
}

/**
 * Drain all pending IPC input messages.
 * Returns messages found, or empty array.
 */
function drainIpcInput(): string[] {
  try {
    fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
    const files = fs.readdirSync(IPC_INPUT_DIR)
      .filter(f => f.endsWith('.json'))
      .sort();

    const messages: string[] = [];
    for (const file of files) {
      const filePath = path.join(IPC_INPUT_DIR, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        fs.unlinkSync(filePath);
        if (data.type === 'message' && data.text) {
          messages.push(data.text);
        }
      } catch (err) {
        log(`Failed to process input file ${file}: ${err instanceof Error ? err.message : String(err)}`);
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
    }
    return messages;
  } catch (err) {
    log(`IPC drain error: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Wait for a new IPC message or _close sentinel.
 * Returns the messages as a single string, or null if _close.
 */
function waitForIpcMessage(): Promise<string | null> {
  return new Promise((resolve) => {
    const poll = () => {
      if (shouldClose()) {
        resolve(null);
        return;
      }
      const messages = drainIpcInput();
      if (messages.length > 0) {
        resolve(messages.join('\n'));
        return;
      }
      setTimeout(poll, IPC_POLL_MS);
    };
    poll();
  });
}

/**
 * Run a single query and stream results via writeOutput.
 * Uses MessageStream (AsyncIterable) to keep isSingleUserTurn=false,
 * allowing agent teams subagents to run to completion.
 * Also pipes IPC messages into the stream during the query.
 */
async function runQuery(
  prompt: string,
  sessionId: string | undefined,
  mcpServerPath: string,
  containerInput: ContainerInput,
  sdkEnv: Record<string, string | undefined>,
  modelPolicy: ModelPolicy,
  resumeAt?: string,
): Promise<{
  newSessionId?: string;
  lastAssistantUuid?: string;
  closedDuringQuery: boolean;
  stats: QueryStats;
}> {
  const stream = new MessageStream();
  stream.push(prompt);

  // Poll IPC for follow-up messages and _close sentinel during the query
  let ipcPolling = true;
  let closedDuringQuery = false;
  const pollIpcDuringQuery = () => {
    if (!ipcPolling) return;
    if (shouldClose()) {
      log('Close sentinel detected during query, ending stream');
      closedDuringQuery = true;
      stream.end();
      ipcPolling = false;
      return;
    }
    const messages = drainIpcInput();
    for (const text of messages) {
      log(`Piping IPC message into active query (${text.length} chars)`);
      stream.push(text);
    }
    setTimeout(pollIpcDuringQuery, IPC_POLL_MS);
  };
  setTimeout(pollIpcDuringQuery, IPC_POLL_MS);

  let newSessionId: string | undefined;
  let lastAssistantUuid: string | undefined;
  let messageCount = 0;
  let resultCount = 0;
  let modelName: string | undefined;
  let billedTokens = 0;
  let lastResultText: string | undefined;

  // Load global CLAUDE.md as additional system context (shared across all groups)
  const globalClaudeMdPath = '/workspace/global/CLAUDE.md';
  let globalClaudeMd: string | undefined;
  if (!containerInput.isMain && fs.existsSync(globalClaudeMdPath)) {
    globalClaudeMd = fs.readFileSync(globalClaudeMdPath, 'utf-8');
  }

  // Main now runs in session workspace, while persistent instructions live in
  // /workspace/project/groups/main/CLAUDE.md.
  const mainClaudeMdPath = '/workspace/project/groups/main/CLAUDE.md';
  let mainClaudeMd: string | undefined;
  if (containerInput.isMain && fs.existsSync(mainClaudeMdPath)) {
    mainClaudeMd = fs.readFileSync(mainClaudeMdPath, 'utf-8');
  }

  const promptAppendParts: string[] = [];
  if (mainClaudeMd) promptAppendParts.push(mainClaudeMd);
  if (globalClaudeMd) promptAppendParts.push(globalClaudeMd);
  const configuredMaxOutputTokens = normalizePositiveIntEnv(
    sdkEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
  );
  const runtimeOutputPolicy = [
    '## Runtime Output Policy',
    configuredMaxOutputTokens
      ? `- Hard output token limit per response: ${configuredMaxOutputTokens}.`
      : '- Output token limits may still be enforced by upstream model defaults.',
    '- If content is large, write full payload to `/workspace/group/artifacts/deliverables/` and return summary + deliverable id/path only.',
    '- Keep chat responses concise and avoid dumping large payload inline.',
  ].join('\n');
  promptAppendParts.push(runtimeOutputPolicy);
  const appendedSystemPrompt = promptAppendParts.join('\n\n');

  // Discover additional directories mounted at /workspace/extra/*
  // These are passed to the SDK so their CLAUDE.md files are loaded automatically
  const extraDirs: string[] = [];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        extraDirs.push(fullPath);
      }
    }
  }
  if (extraDirs.length > 0) {
    log(`Additional directories: ${extraDirs.join(', ')}`);
  }

  for await (const message of query({
    prompt: stream,
    options: {
      cwd: '/workspace/group',
      additionalDirectories: extraDirs.length > 0 ? extraDirs : undefined,
      resume: sessionId,
      resumeSessionAt: resumeAt,
      systemPrompt: appendedSystemPrompt
        ? { type: 'preset' as const, preset: 'claude_code' as const, append: appendedSystemPrompt }
        : undefined,
      allowedTools: [
        'Bash',
        'Read', 'Write', 'Edit', 'Glob', 'Grep',
        'WebSearch', 'WebFetch',
        'Task', 'TaskOutput', 'TaskStop',
        'TeamCreate', 'TeamDelete', 'SendMessage',
        'TodoWrite', 'ToolSearch', 'Skill',
        'NotebookEdit',
        'mcp__nanoclaw__*'
      ],
      env: sdkEnv,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      settingSources: ['project', 'user'],
      mcpServers: {
        nanoclaw: {
          command: 'node',
          args: [mcpServerPath],
          env: {
            NANOCLAW_CHAT_JID: containerInput.chatJid,
            NANOCLAW_GROUP_FOLDER: containerInput.groupFolder,
            NANOCLAW_IS_MAIN: containerInput.isMain ? '1' : '0',
          },
        },
      },
      hooks: {
        PreCompact: [{ hooks: [createPreCompactHook(containerInput.assistantName)] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [createSanitizeBashHook()] }],
      },
    }
  })) {
    messageCount++;
    const msgType = message.type === 'system' ? `system/${(message as { subtype?: string }).subtype}` : message.type;
    const summary = summarizeMessage(message);
    const preview = getMessagePreview(message);
    const usage = findMessageUsage(message);
    const summaryPart = summary ? ` ${summary}` : '';
    const usagePart = usage ? ` usage(${formatUsageInline(usage)})` : '';
    log(`[msg #${messageCount}] type=${msgType}${summaryPart}${usagePart}`);
    if (preview) {
      log(`[msg #${messageCount} detail] ${preview}`);
    }

    if (message.type === 'assistant' && 'uuid' in message) {
      lastAssistantUuid = (message as { uuid: string }).uuid;
    }

    if (message.type === 'system' && message.subtype === 'init') {
      newSessionId = message.session_id;
      log(`Session initialized: ${newSessionId}`);
      const initModel = normalizeModelName((message as { model?: string }).model);
      if (initModel) {
        modelName = initModel;
      }
      if (modelName && isModelMatched(modelName, modelPolicy.blockedPatterns)) {
        throw new Error(
          `Blocked model detected by policy: ${modelName}. Please change your model configuration.`,
        );
      }
    }

    if (message.type === 'system' && (message as { subtype?: string }).subtype === 'task_notification') {
      const tn = message as { task_id: string; status: string; summary: string };
      log(`Task notification: task=${tn.task_id} status=${tn.status} summary=${tn.summary}`);
    }

    if (message.type === 'result') {
      resultCount++;
      const rawTextResult = 'result' in message ? (message as { result?: string }).result : null;
      let textResult = rawTextResult;
      const fallbackUsage = findMessageUsage(message);
      const resultUsagePart = fallbackUsage ? ` usage(${formatUsageInline(fallbackUsage)})` : '';
      billedTokens += billedTokensFromUsage(fallbackUsage);
      if (rawTextResult) {
        const offloaded = maybeOffloadLargeResult(rawTextResult, modelName);
        textResult = offloaded.resultText;
        if (offloaded.deliverablePath) {
          log(`Offloaded large result to deliverable: ${offloaded.deliverablePath}`);
        }
        lastResultText = rawTextResult;
      }
      log(`Result #${resultCount}: subtype=${message.subtype}${resultUsagePart}${textResult ? ` text=${textResult.slice(0, 200)}` : ''}`);
      writeOutput({
        status: 'success',
        result: textResult || null,
        newSessionId
      });
    }
  }

  ipcPolling = false;
  log(`Query done. Messages: ${messageCount}, results: ${resultCount}, lastAssistantUuid: ${lastAssistantUuid || 'none'}, closedDuringQuery: ${closedDuringQuery}`);
  return {
    newSessionId,
    lastAssistantUuid,
    closedDuringQuery,
    stats: {
      billedTokens,
      modelName,
      lastResultText,
    },
  };
}

async function main(): Promise<void> {
  let containerInput: ContainerInput;

  try {
    const stdinData = await readStdin();
    containerInput = JSON.parse(stdinData);
    // Delete the temp file the entrypoint wrote — it contains secrets
    try { fs.unlinkSync('/tmp/input.json'); } catch { /* may not exist */ }
    log(`Received input for group: ${containerInput.groupFolder}`);
  } catch (err) {
    writeOutput({
      status: 'error',
      result: null,
      error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`
    });
    process.exit(1);
  }

  // Build SDK env: merge secrets into process.env for the SDK only.
  // Secrets never touch process.env itself, so Bash subprocesses can't see them.
  const sdkEnv: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(containerInput.secrets || {})) {
    sdkEnv[key] = value;
  }
  const configuredMaxOutputTokens = normalizePositiveIntEnv(
    sdkEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
  );
  if (configuredMaxOutputTokens) {
    sdkEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS = configuredMaxOutputTokens;
    log(`Using configured CLAUDE_CODE_MAX_OUTPUT_TOKENS=${configuredMaxOutputTokens}`);
  } else {
    delete sdkEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    log('No CLAUDE_CODE_MAX_OUTPUT_TOKENS configured; using upstream model defaults.');
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'ipc-mcp-stdio.js');
  const modelPolicy = buildModelPolicy(containerInput);

  let sessionId = containerInput.sessionId;
  fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });

  // Clean up stale _close sentinel from previous container runs
  try { fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL); } catch { /* ignore */ }

  // Build initial prompt (drain any pending IPC messages too)
  let prompt = containerInput.prompt;
  if (containerInput.isScheduledTask) {
    prompt = `[SCHEDULED TASK - The following message was sent automatically and is not coming directly from the user or group.]\n\n${prompt}`;
  }
  const pending = drainIpcInput();
  if (pending.length > 0) {
    log(`Draining ${pending.length} pending IPC messages into initial prompt`);
    prompt += '\n' + pending.join('\n');
  }

  // Query loop: run query → wait for IPC message → run new query → repeat
  let resumeAt: string | undefined;
  let sessionBilledTokens = 0;
  let sessionModelName = '';
  let sessionLastResultText: string | undefined;
  let sessionQueryBilledTokens: number[] = [];
  let pendingRolloverPrefix: string | undefined;
  try {
    while (true) {
      const preflightGuardModel =
        isModelMatched(sessionModelName, modelPolicy.costGuardPatterns);
      if (
        preflightGuardModel &&
        modelPolicy.costGuardThreshold > 0 &&
        sessionBilledTokens > 0
      ) {
        const reserve = computeGuardReserve(sessionModelName, modelPolicy);
        const dynamic = estimateDynamicReserve(
          modelPolicy,
          reserve.staticReserve,
          sessionQueryBilledTokens,
        );
        const preflightLimit = Math.max(
          0,
          modelPolicy.costGuardThreshold - dynamic.dynamicReserve,
        );
        if (preflightLimit > 0 && sessionBilledTokens >= preflightLimit) {
          const summary: RolloverSummary = {
            mode: 'preflight',
            reason: 'predicted next query may cross threshold',
            modelName: sessionModelName,
            billedTokens: sessionBilledTokens,
            threshold: modelPolicy.costGuardThreshold,
            baseMargin: modelPolicy.costGuardMargin,
            modelReserve: reserve.modelReserve,
            staticReserve: reserve.staticReserve,
            dynamicReserve: dynamic.dynamicReserve,
            limit: preflightLimit,
            recentQueryBilledTokens: [...sessionQueryBilledTokens],
            predictedNextQueryTokens: dynamic.predictedNextQueryTokens,
          };
          const notePath = writeRolloverMemoryNote(summary, sessionLastResultText);
          log(
            `Model cost preflight triggered for ${sessionModelName}: billed=${sessionBilledTokens}, limit=${preflightLimit}, dynamicReserve=${dynamic.dynamicReserve}.${notePath ? ` note=${notePath}` : ''}`,
          );
          pendingRolloverPrefix = buildRolloverPrefix(summary, notePath);
          const reset = resetSessionGuardState();
          sessionId = reset.sessionId;
          resumeAt = reset.resumeAt;
          sessionBilledTokens = reset.sessionBilledTokens;
          sessionModelName = reset.sessionModelName;
          sessionLastResultText = reset.sessionLastResultText;
          sessionQueryBilledTokens = reset.sessionQueryBilledTokens;
        }
      }

      const activePrompt = pendingRolloverPrefix
        ? `${pendingRolloverPrefix}\n${prompt}`
        : prompt;
      pendingRolloverPrefix = undefined;
      log(`Starting query (session: ${sessionId || 'new'}, resumeAt: ${resumeAt || 'latest'})...`);

      const queryResult = await runQuery(
        activePrompt,
        sessionId,
        mcpServerPath,
        containerInput,
        sdkEnv,
        modelPolicy,
        resumeAt,
      );
      if (queryResult.newSessionId) {
        sessionId = queryResult.newSessionId;
      }
      if (queryResult.lastAssistantUuid) {
        resumeAt = queryResult.lastAssistantUuid;
      }
      if (queryResult.stats.modelName && !sessionModelName) {
        sessionModelName = queryResult.stats.modelName;
      }
      if (queryResult.stats.lastResultText) {
        sessionLastResultText = queryResult.stats.lastResultText;
      }
      const queryBilledTokens = queryResult.stats.billedTokens;
      if (queryBilledTokens > 0) {
        sessionQueryBilledTokens.push(queryBilledTokens);
        const maxHistory = Math.max(1, modelPolicy.costGuardDynamicLookback * 2);
        if (sessionQueryBilledTokens.length > maxHistory) {
          sessionQueryBilledTokens = sessionQueryBilledTokens.slice(-maxHistory);
        }
      }
      sessionBilledTokens += queryBilledTokens;

      const shouldGuardModel =
        isModelMatched(sessionModelName, modelPolicy.costGuardPatterns);
      if (shouldGuardModel && modelPolicy.costGuardThreshold > 0) {
        const reserve = computeGuardReserve(sessionModelName, modelPolicy);
        const hardLimit = Math.max(
          0,
          modelPolicy.costGuardThreshold - reserve.staticReserve,
        );
        if (hardLimit > 0 && sessionBilledTokens >= hardLimit) {
          const dynamic = estimateDynamicReserve(
            modelPolicy,
            reserve.staticReserve,
            sessionQueryBilledTokens,
          );
          const summary: RolloverSummary = {
            mode: 'postflight',
            reason: 'session billed tokens reached hard guard limit',
            modelName: sessionModelName,
            billedTokens: sessionBilledTokens,
            threshold: modelPolicy.costGuardThreshold,
            baseMargin: modelPolicy.costGuardMargin,
            modelReserve: reserve.modelReserve,
            staticReserve: reserve.staticReserve,
            dynamicReserve: dynamic.dynamicReserve,
            limit: hardLimit,
            recentQueryBilledTokens: [...sessionQueryBilledTokens],
            predictedNextQueryTokens: dynamic.predictedNextQueryTokens,
          };
          const notePath = writeRolloverMemoryNote(summary, sessionLastResultText);
          log(
            `Model cost hard guard triggered for ${sessionModelName}: billed=${sessionBilledTokens}, limit=${hardLimit}, staticReserve=${reserve.staticReserve}.${notePath ? ` note=${notePath}` : ''}`,
          );
          pendingRolloverPrefix = buildRolloverPrefix(summary, notePath);
          const reset = resetSessionGuardState();
          sessionId = reset.sessionId;
          resumeAt = reset.resumeAt;
          sessionBilledTokens = reset.sessionBilledTokens;
          sessionModelName = reset.sessionModelName;
          sessionLastResultText = reset.sessionLastResultText;
          sessionQueryBilledTokens = reset.sessionQueryBilledTokens;
        }
      }

      // If _close was consumed during the query, exit immediately.
      // Don't emit a session-update marker (it would reset the host's
      // idle timer and cause a 30-min delay before the next _close).
      if (queryResult.closedDuringQuery) {
        log('Close sentinel consumed during query, exiting');
        break;
      }

      // Emit session update so host can track it
      writeOutput({ status: 'success', result: null, newSessionId: sessionId });

      log('Query ended, waiting for next IPC message...');

      // Wait for the next message or _close sentinel
      const nextMessage = await waitForIpcMessage();
      if (nextMessage === null) {
        log('Close sentinel received, exiting');
        break;
      }

      log(`Got new message (${nextMessage.length} chars), starting new query`);
      prompt = nextMessage;
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log(`Agent error: ${errorMessage}`);
    writeOutput({
      status: 'error',
      result: null,
      newSessionId: sessionId,
      error: errorMessage
    });
    process.exit(1);
  }
}

main();
