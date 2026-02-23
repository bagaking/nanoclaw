/**
 * Container Runner for NanoClaw
 * Spawns agent execution in Apple Container and handles IPC
 */
import { ChildProcess, exec, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  CONTAINER_CPUS,
  CONTAINER_IMAGE,
  CONTAINER_MAX_OUTPUT_SIZE,
  CONTAINER_MEMORY,
  CONTAINER_PIDS_LIMIT,
  CONTAINER_TIMEOUT,
  DATA_DIR,
  GROUPS_DIR,
  IDLE_TIMEOUT,
} from './config.js';
import { readEnvFile } from './env.js';
import { logger } from './logger.js';
import { validateAdditionalMounts } from './mount-security.js';
import { RegisteredGroup } from './types.js';

// Sentinel markers for robust output parsing (must match agent-runner)
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';
const LIVE_LOG_MAX_CHARS = 1_000_000;

interface LiveContainerLogState {
  groupFolder: string;
  containerName: string;
  startedAtMs: number;
  updatedAtMs: number;
  endedAtMs?: number;
  exitCode?: number | null;
  active: boolean;
  truncated: boolean;
  content: string;
  partialStdoutLine: string;
  partialStderrLine: string;
}

export interface LiveContainerLogSnapshot {
  groupFolder: string;
  containerName: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  active: boolean;
  truncated: boolean;
  content: string;
}

const liveContainerLogs = new Map<string, LiveContainerLogState>();

function appendLiveContent(state: LiveContainerLogState, line: string): void {
  state.updatedAtMs = Date.now();
  state.content += line;
  if (state.content.length <= LIVE_LOG_MAX_CHARS) return;
  state.content = state.content.slice(-LIVE_LOG_MAX_CHARS);
  state.truncated = true;
}

function appendLiveLines(
  state: LiveContainerLogState,
  stream: 'stdout' | 'stderr',
  chunk: string,
): void {
  const prev = stream === 'stdout' ? state.partialStdoutLine : state.partialStderrLine;
  const merged = prev + chunk;
  const lines = merged.split(/\r?\n/);
  const pending = lines.pop() || '';

  if (stream === 'stdout') {
    state.partialStdoutLine = pending;
  } else {
    state.partialStderrLine = pending;
  }

  for (const raw of lines) {
    if (!raw) continue;
    if (raw === OUTPUT_START_MARKER || raw === OUTPUT_END_MARKER) continue;
    appendLiveContent(
      state,
      `[${new Date().toISOString()}] [${stream}] ${raw}\n`,
    );
  }
}

function flushLiveLineRemainder(
  state: LiveContainerLogState,
  stream: 'stdout' | 'stderr',
): void {
  const pending = stream === 'stdout' ? state.partialStdoutLine : state.partialStderrLine;
  if (stream === 'stdout') {
    state.partialStdoutLine = '';
  } else {
    state.partialStderrLine = '';
  }
  if (!pending) return;
  if (pending === OUTPUT_START_MARKER || pending === OUTPUT_END_MARKER) return;
  appendLiveContent(
    state,
    `[${new Date().toISOString()}] [${stream}] ${pending}\n`,
  );
}

function startLiveLog(groupFolder: string, containerName: string): void {
  liveContainerLogs.set(groupFolder, {
    groupFolder,
    containerName,
    startedAtMs: Date.now(),
    updatedAtMs: Date.now(),
    active: true,
    truncated: false,
    content: '',
    partialStdoutLine: '',
    partialStderrLine: '',
  });
}

function finishLiveLog(
  groupFolder: string,
  code: number | null,
): void {
  const state = liveContainerLogs.get(groupFolder);
  if (!state) return;
  flushLiveLineRemainder(state, 'stdout');
  flushLiveLineRemainder(state, 'stderr');
  state.active = false;
  state.exitCode = code;
  state.endedAtMs = Date.now();
  state.updatedAtMs = Date.now();
}

export function getLiveContainerLogSnapshot(
  groupFolder: string,
): LiveContainerLogSnapshot | undefined {
  const state = liveContainerLogs.get(groupFolder);
  if (!state) return undefined;
  return {
    groupFolder: state.groupFolder,
    containerName: state.containerName,
    startedAt: new Date(state.startedAtMs).toISOString(),
    updatedAt: new Date(state.updatedAtMs).toISOString(),
    endedAt: state.endedAtMs ? new Date(state.endedAtMs).toISOString() : undefined,
    exitCode: state.exitCode,
    active: state.active,
    truncated: state.truncated,
    content: state.content,
  };
}

function getHomeDir(): string {
  const home = process.env.HOME || os.homedir();
  if (!home) {
    throw new Error(
      'Unable to determine home directory: HOME environment variable is not set and os.homedir() returned empty',
    );
  }
  return home;
}

export interface ContainerInput {
  prompt: string;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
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

export interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
}

interface VolumeMount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

interface SkillSyncResult {
  copied: string[];
  merged: string[];
  failed: string[];
}

interface GlobalSkillLinkResult {
  linked: string[];
  skipped: string[];
  removed: string[];
  failed: string[];
}

interface MainWorkspaceReconcileResult {
  moved: string[];
  merged: string[];
  failed: string[];
}

function syncSkillsDirectory(
  sourceDir: string,
  targetDir: string,
): SkillSyncResult {
  const result: SkillSyncResult = {
    copied: [],
    merged: [],
    failed: [],
  };
  if (!fs.existsSync(sourceDir)) return result;

  fs.mkdirSync(targetDir, { recursive: true });
  for (const skillName of fs.readdirSync(sourceDir)) {
    const sourceSkillDir = path.join(sourceDir, skillName);
    let sourceStat: fs.Stats;
    try {
      sourceStat = fs.statSync(sourceSkillDir);
    } catch {
      continue;
    }
    if (!sourceStat.isDirectory()) continue;

    const targetSkillDir = path.join(targetDir, skillName);
    const existed = fs.existsSync(targetSkillDir);
    try {
      fs.cpSync(sourceSkillDir, targetSkillDir, {
        recursive: true,
        force: false,
        errorOnExist: false,
      });
      if (existed) {
        result.merged.push(skillName);
      } else {
        result.copied.push(skillName);
      }
    } catch {
      result.failed.push(skillName);
    }
  }

  return result;
}

function reconcileMainWorkspaceLayout(
  mainGroupDir: string,
  mainWorkspaceDir: string,
  mainLogsDir: string,
): MainWorkspaceReconcileResult {
  const result: MainWorkspaceReconcileResult = {
    moved: [],
    merged: [],
    failed: [],
  };

  fs.mkdirSync(mainWorkspaceDir, { recursive: true });
  fs.mkdirSync(mainLogsDir, { recursive: true });
  if (!fs.existsSync(mainGroupDir)) return result;

  const keepInMain = new Set(['CLAUDE.md', 'skills']);

  for (const entry of fs.readdirSync(mainGroupDir)) {
    if (keepInMain.has(entry)) continue;
    const srcPath = path.join(mainGroupDir, entry);
    const destinationPath =
      entry === 'logs' ? mainLogsDir : path.join(mainWorkspaceDir, entry);

    try {
      if (!fs.existsSync(destinationPath)) {
        fs.renameSync(srcPath, destinationPath);
        result.moved.push(entry);
        continue;
      }

      const srcStat = fs.lstatSync(srcPath);
      const dstStat = fs.lstatSync(destinationPath);

      if (srcStat.isDirectory() && dstStat.isDirectory()) {
        fs.cpSync(srcPath, destinationPath, { recursive: true, force: true });
        fs.rmSync(srcPath, { recursive: true, force: true });
        result.merged.push(entry);
        continue;
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const relocated = `${entry}.migrated-${stamp}`;
      fs.renameSync(srcPath, path.join(mainWorkspaceDir, relocated));
      result.merged.push(`${entry} -> ${relocated}`);
    } catch {
      result.failed.push(entry);
    }
  }

  return result;
}

function reconcileGlobalSkillLinks(
  localSkillsDir: string,
  globalSkillsDir: string,
): GlobalSkillLinkResult {
  const result: GlobalSkillLinkResult = {
    linked: [],
    skipped: [],
    removed: [],
    failed: [],
  };

  fs.mkdirSync(localSkillsDir, { recursive: true });
  if (!fs.existsSync(globalSkillsDir)) return result;

  const relativeTargetPrefix = '../_global_skills/';
  const absoluteTargetPrefix = '/home/node/.claude/_global_skills/';
  const globalSkillNames = new Set<string>();

  const normalizeReadlinkTarget = (target: string): string =>
    target.replace(/\\/g, '/');

  const getGlobalSkillNameFromTarget = (target: string): string | undefined => {
    if (target.startsWith(relativeTargetPrefix)) {
      return target.slice(relativeTargetPrefix.length).split('/')[0];
    }
    if (target.startsWith(absoluteTargetPrefix)) {
      return target.slice(absoluteTargetPrefix.length).split('/')[0];
    }
    return undefined;
  };

  for (const skillName of fs.readdirSync(globalSkillsDir)) {
    const globalSkillPath = path.join(globalSkillsDir, skillName);
    let globalSkillStat: fs.Stats;
    try {
      globalSkillStat = fs.statSync(globalSkillPath);
    } catch {
      continue;
    }
    if (!globalSkillStat.isDirectory()) continue;
    globalSkillNames.add(skillName);

    const localSkillPath = path.join(localSkillsDir, skillName);
    let localSkillStat: fs.Stats | undefined;
    try {
      localSkillStat = fs.lstatSync(localSkillPath);
    } catch {
      localSkillStat = undefined;
    }

    if (localSkillStat) {
      // Local skill exists (either custom dir or existing link): local wins.
      result.skipped.push(skillName);
      continue;
    }

    try {
      fs.symlinkSync(`${relativeTargetPrefix}${skillName}`, localSkillPath, 'dir');
      result.linked.push(skillName);
    } catch {
      result.failed.push(skillName);
    }
  }

  // Remove stale links previously generated by this reconciler.
  for (const entry of fs.readdirSync(localSkillsDir)) {
    const localSkillPath = path.join(localSkillsDir, entry);
    let localSkillStat: fs.Stats;
    try {
      localSkillStat = fs.lstatSync(localSkillPath);
    } catch {
      continue;
    }
    if (!localSkillStat.isSymbolicLink()) continue;

    let target: string;
    try {
      target = normalizeReadlinkTarget(fs.readlinkSync(localSkillPath));
    } catch {
      continue;
    }

    const linkedSkillName = getGlobalSkillNameFromTarget(target);
    if (!linkedSkillName) continue;
    if (globalSkillNames.has(linkedSkillName)) continue;

    try {
      fs.unlinkSync(localSkillPath);
      result.removed.push(entry);
    } catch {
      result.failed.push(entry);
    }
  }

  return result;
}

function buildVolumeMounts(
  group: RegisteredGroup,
  isMain: boolean,
): VolumeMount[] {
  const mounts: VolumeMount[] = [];
  const projectRoot = process.cwd();
  const groupDir = path.join(GROUPS_DIR, group.folder);
  const mainWorkspaceDir = path.join(DATA_DIR, 'sessions', group.folder, 'workspace');
  const mainLogsDir = path.join(DATA_DIR, 'sessions', group.folder, 'logs');

  if (isMain) {
    // Keep groups/main clean: only CLAUDE.md + skills stay there.
    // All other runtime/user files live under data/sessions/main/workspace.
    const layout = reconcileMainWorkspaceLayout(groupDir, mainWorkspaceDir, mainLogsDir);
    if (layout.moved.length > 0 || layout.merged.length > 0 || layout.failed.length > 0) {
      logger.info({
        group: group.name,
        moved: layout.moved,
        merged: layout.merged,
        failed: layout.failed,
      }, 'Reconciled main workspace layout');
    }

    // Main gets the entire project root mounted
    mounts.push({
      hostPath: projectRoot,
      containerPath: '/workspace/project',
      readonly: false,
    });

    // Main workspace is session-scoped; persistent config stays in groups/main.
    mounts.push({
      hostPath: mainWorkspaceDir,
      containerPath: '/workspace/group',
      readonly: false,
    });
  } else {
    // Other groups only get their own folder
    mounts.push({
      hostPath: groupDir,
      containerPath: '/workspace/group',
      readonly: false,
    });

    // Global memory directory (read-only for non-main)
    // Apple Container only supports directory mounts, not file mounts
    const globalDir = path.join(GROUPS_DIR, 'global');
    if (fs.existsSync(globalDir)) {
      mounts.push({
        hostPath: globalDir,
        containerPath: '/workspace/global',
        readonly: true,
      });
    }
  }

  // Per-group Claude sessions directory (isolated from other groups)
  // Each group gets their own .claude/ to prevent cross-group session access
  const groupSessionsDir = path.join(
    DATA_DIR,
    'sessions',
    group.folder,
    '.claude',
  );
  fs.mkdirSync(groupSessionsDir, { recursive: true });
  const settingsFile = path.join(groupSessionsDir, 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(settingsFile, JSON.stringify({
      env: {
        // Enable agent swarms (subagent orchestration)
        // https://code.claude.com/docs/en/agent-teams#orchestrate-teams-of-claude-code-sessions
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
        // Load CLAUDE.md from additional mounted directories
        // https://code.claude.com/docs/en/memory#load-memory-from-additional-directories
        CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
        // Enable Claude's memory feature (persists user preferences between sessions)
        // https://code.claude.com/docs/en/memory#manage-auto-memory
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
      },
    }, null, 2) + '\n');
  }

  const builtinSkillsDir = path.join(process.cwd(), 'container', 'skills');
  const sessionSkillsDir = path.join(groupSessionsDir, 'skills');
  const globalSkillsDir = path.join(GROUPS_DIR, 'global', 'skills');
  fs.mkdirSync(globalSkillsDir, { recursive: true });
  let mainSharedSkillsDir: string | undefined;
  let localSkillsDir = sessionSkillsDir;

  if (isMain) {
    // Main skill SSOT: /workspace/project/groups/main/skills (host: groups/main/skills)
    // Runtime still reads /home/node/.claude/skills via an explicit bind mount.
    mainSharedSkillsDir = path.join(GROUPS_DIR, group.folder, 'skills');
    fs.mkdirSync(mainSharedSkillsDir, { recursive: true });
    localSkillsDir = mainSharedSkillsDir;

    // One-time migration from legacy per-session skills into shared main skills.
    const migrationMarker = path.join(
      mainSharedSkillsDir,
      '.legacy-session-skills-migrated',
    );
    if (!fs.existsSync(migrationMarker)) {
      const migrated = syncSkillsDirectory(sessionSkillsDir, mainSharedSkillsDir);
      if (migrated.copied.length > 0 || migrated.failed.length > 0) {
        logger.info({
          group: group.name,
          copied: migrated.copied,
          failed: migrated.failed,
        }, 'Migrated legacy session skills to main shared skills');
      }
      if (migrated.failed.length === 0) {
        fs.writeFileSync(
          migrationMarker,
          `${new Date().toISOString()}\n`,
          'utf-8',
        );
      }
    }

    // Seed built-in skills without overwriting user-installed/edited skills.
    const seeded = syncSkillsDirectory(builtinSkillsDir, localSkillsDir);
    if (seeded.copied.length > 0 || seeded.failed.length > 0) {
      logger.info({
        group: group.name,
        copied: seeded.copied,
        failed: seeded.failed,
      }, 'Seeded built-in skills into main shared skills');
    }
  } else {
    // Non-main groups keep isolated per-group skill directories under session storage.
    const seeded = syncSkillsDirectory(builtinSkillsDir, sessionSkillsDir);
    if (seeded.copied.length > 0 || seeded.failed.length > 0) {
      logger.info({
        group: group.name,
        copied: seeded.copied,
        failed: seeded.failed,
      }, 'Seeded built-in skills into group session skills');
    }
  }

  const linked = reconcileGlobalSkillLinks(localSkillsDir, globalSkillsDir);
  if (linked.linked.length > 0 || linked.removed.length > 0 || linked.failed.length > 0) {
    logger.info({
      group: group.name,
      linked: linked.linked,
      removed: linked.removed,
      failed: linked.failed,
    }, 'Reconciled global read-only skills into local skills view');
  }

  mounts.push({
    hostPath: groupSessionsDir,
    containerPath: '/home/node/.claude',
    readonly: false,
  });
  if (mainSharedSkillsDir) {
    mounts.push({
      hostPath: mainSharedSkillsDir,
      containerPath: '/home/node/.claude/skills',
      readonly: false,
    });
  }
  mounts.push({
    hostPath: globalSkillsDir,
    containerPath: '/home/node/.claude/_global_skills',
    readonly: true,
  });

  // Per-group IPC namespace: each group gets its own IPC directory
  // This prevents cross-group privilege escalation via IPC
  const groupIpcDir = path.join(DATA_DIR, 'ipc', group.folder);
  fs.mkdirSync(path.join(groupIpcDir, 'messages'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'input'), { recursive: true });
  mounts.push({
    hostPath: groupIpcDir,
    containerPath: '/workspace/ipc',
    readonly: false,
  });

  // Mount agent-runner source from host — recompiled on container startup.
  // Bypasses Apple Container's sticky build cache for code changes.
  const agentRunnerSrc = path.join(projectRoot, 'container', 'agent-runner', 'src');
  mounts.push({
    hostPath: agentRunnerSrc,
    containerPath: '/app/src',
    readonly: true,
  });

  // Additional mounts validated against external allowlist (tamper-proof from containers)
  if (group.containerConfig?.additionalMounts) {
    const validatedMounts = validateAdditionalMounts(
      group.containerConfig.additionalMounts,
      group.name,
      isMain,
    );
    mounts.push(...validatedMounts);
  }

  return mounts;
}

/**
 * Read allowed secrets from .env for passing to the container via stdin.
 * Secrets are never written to disk or mounted as files.
 */
function readSecrets(): Record<string, string> {
  const secrets = readEnvFile([
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
  ]);

  // Fallback: read from ~/.claude/settings.json if .env is incomplete.
  const settingsPath = path.join(getHomeDir(), '.claude', 'settings.json');
  try {
    if (fs.existsSync(settingsPath)) {
      const settingsContent = fs.readFileSync(settingsPath, 'utf-8');
      const settings = JSON.parse(settingsContent);
      if (settings.env) {
        if (settings.env.ANTHROPIC_API_KEY && !secrets.ANTHROPIC_API_KEY) {
          secrets.ANTHROPIC_API_KEY = settings.env.ANTHROPIC_API_KEY;
        }
        if (settings.env.CLAUDE_CODE_OAUTH_TOKEN && !secrets.CLAUDE_CODE_OAUTH_TOKEN) {
          secrets.CLAUDE_CODE_OAUTH_TOKEN = settings.env.CLAUDE_CODE_OAUTH_TOKEN;
        }
        if (settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS && !secrets.CLAUDE_CODE_MAX_OUTPUT_TOKENS) {
          secrets.CLAUDE_CODE_MAX_OUTPUT_TOKENS = settings.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
        }
        if (settings.env.ANTHROPIC_BASE_URL && !secrets.ANTHROPIC_BASE_URL) {
          secrets.ANTHROPIC_BASE_URL = settings.env.ANTHROPIC_BASE_URL;
        }
      }
    }
  } catch (error) {
    logger.warn({ error }, 'Failed to read settings from ~/.claude/settings.json');
  }

  return secrets;
}

function buildContainerArgs(mounts: VolumeMount[], containerName: string): string[] {
  const args: string[] = ['run', '-i', '--rm', '--name', containerName];

  if (CONTAINER_CPUS) {
    args.push('--cpus', CONTAINER_CPUS);
  }
  if (CONTAINER_MEMORY) {
    args.push('--memory', CONTAINER_MEMORY);
  }
  if (CONTAINER_PIDS_LIMIT > 0) {
    args.push('--pids-limit', String(CONTAINER_PIDS_LIMIT));
  }

  // Docker: --mount syntax works for both readonly and read-write
  for (const mount of mounts) {
    args.push(
      '--mount',
      `type=bind,source=${mount.hostPath},target=${mount.containerPath},readonly=${mount.readonly}`,
    );
  }

  args.push(CONTAINER_IMAGE);

  return args;
}

export async function runContainerAgent(
  group: RegisteredGroup,
  input: ContainerInput,
  onProcess: (proc: ChildProcess, containerName: string) => void,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<ContainerOutput> {
  const startTime = Date.now();

  const groupDir = path.join(GROUPS_DIR, group.folder);
  fs.mkdirSync(groupDir, { recursive: true });

  const mounts = buildVolumeMounts(group, input.isMain);
  const safeName = group.folder.replace(/[^a-zA-Z0-9-]/g, '-');
  const containerName = `nanoclaw-${safeName}-${Date.now()}`;
  const containerArgs = buildContainerArgs(mounts, containerName);

  logger.debug(
    {
      group: group.name,
      containerName,
      mounts: mounts.map(
        (m) =>
          `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
      ),
      containerArgs: containerArgs.join(' '),
    },
    'Container mount configuration',
  );

  logger.info(
    {
      group: group.name,
      containerName,
      mountCount: mounts.length,
      isMain: input.isMain,
    },
    'Spawning container agent',
  );

  const logsDir = path.join(DATA_DIR, 'sessions', group.folder, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const DEFAULT_LOG_TAIL_CHARS = 200_000;
  const tail = (value: string): { content: string; truncated: boolean; totalChars: number } => {
    if (!value) return { content: '', truncated: false, totalChars: 0 };
    if (value.length <= DEFAULT_LOG_TAIL_CHARS) {
      return { content: value, truncated: false, totalChars: value.length };
    }
    return {
      content: value.slice(-DEFAULT_LOG_TAIL_CHARS),
      truncated: true,
      totalChars: value.length,
    };
  };

  return new Promise((resolve) => {
    const container = spawn('docker', containerArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    startLiveLog(group.folder, containerName);
    onProcess(container, containerName);

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;

    // Pass secrets via stdin (never written to disk or mounted as files)
    input.secrets = readSecrets();
    container.stdin.write(JSON.stringify(input));
    container.stdin.end();
    // Remove secrets from input so they don't appear in logs
    delete input.secrets;

    // Streaming output: parse OUTPUT_START/END marker pairs as they arrive
    let parseBuffer = '';
    let newSessionId: string | undefined;
    let outputChain = Promise.resolve();

    container.stdout.on('data', (data) => {
      const chunk = data.toString();
      const liveState = liveContainerLogs.get(group.folder);
      if (liveState) appendLiveLines(liveState, 'stdout', chunk);

      // Always accumulate for logging
      if (!stdoutTruncated) {
        const remaining = CONTAINER_MAX_OUTPUT_SIZE - stdout.length;
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining);
          stdoutTruncated = true;
          logger.warn(
            { group: group.name, size: stdout.length },
            'Container stdout truncated due to size limit',
          );
        } else {
          stdout += chunk;
        }
      }

      // Stream-parse for output markers
      if (onOutput) {
        parseBuffer += chunk;
        let startIdx: number;
        while ((startIdx = parseBuffer.indexOf(OUTPUT_START_MARKER)) !== -1) {
          const endIdx = parseBuffer.indexOf(OUTPUT_END_MARKER, startIdx);
          if (endIdx === -1) break; // Incomplete pair, wait for more data

          const jsonStr = parseBuffer
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
          parseBuffer = parseBuffer.slice(endIdx + OUTPUT_END_MARKER.length);

          try {
            const parsed: ContainerOutput = JSON.parse(jsonStr);
            if (parsed.newSessionId) {
              newSessionId = parsed.newSessionId;
            }
            hadStreamingOutput = true;
            // Activity detected — reset the hard timeout
            resetTimeout();
            // Call onOutput for all markers (including null results)
            // so idle timers start even for "silent" query completions.
            outputChain = outputChain.then(() => onOutput(parsed));
          } catch (err) {
            logger.warn(
              { group: group.name, error: err },
              'Failed to parse streamed output chunk',
            );
          }
        }
      }
    });

    container.stderr.on('data', (data) => {
      const chunk = data.toString();
      const liveState = liveContainerLogs.get(group.folder);
      if (liveState) appendLiveLines(liveState, 'stderr', chunk);
      const lines = chunk.trim().split('\n');
      for (const line of lines) {
        if (line) logger.debug({ container: group.folder }, line);
      }
      // Don't reset timeout on stderr — SDK writes debug logs continuously.
      // Timeout only resets on actual output (OUTPUT_MARKER in stdout).
      if (stderrTruncated) return;
      const remaining = CONTAINER_MAX_OUTPUT_SIZE - stderr.length;
      if (chunk.length > remaining) {
        stderr += chunk.slice(0, remaining);
        stderrTruncated = true;
        logger.warn(
          { group: group.name, size: stderr.length },
          'Container stderr truncated due to size limit',
        );
      } else {
        stderr += chunk;
      }
    });

    let timedOut = false;
    let hadStreamingOutput = false;
    const configTimeout = group.containerConfig?.timeout || CONTAINER_TIMEOUT;
    // Grace period: hard timeout must be at least IDLE_TIMEOUT + 30s so the
    // graceful _close sentinel has time to trigger before the hard kill fires.
    const timeoutMs = Math.max(configTimeout, IDLE_TIMEOUT + 30_000);

    const killOnTimeout = () => {
      timedOut = true;
      logger.error({ group: group.name, containerName }, 'Container timeout, stopping gracefully');
      exec(`docker stop ${containerName}`, { timeout: 15000 }, (err) => {
        if (err) {
          logger.warn({ group: group.name, containerName, err }, 'Graceful stop failed, force killing');
          container.kill('SIGKILL');
        }
      });
    };

    let timeout = setTimeout(killOnTimeout, timeoutMs);

    // Reset the timeout whenever there's activity (streaming output)
    const resetTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(killOnTimeout, timeoutMs);
    };

    container.on('close', (code) => {
      finishLiveLog(group.folder, code);
      clearTimeout(timeout);
      const duration = Date.now() - startTime;

      if (timedOut) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const timeoutLog = path.join(logsDir, `container-${ts}.log`);
        const isVerbose =
          process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace';
        const stderrTail = tail(stderr);
        const stdoutTail = tail(stdout);

        const lines = [
          `=== Container Run Log (TIMEOUT) ===`,
          `Timestamp: ${new Date().toISOString()}`,
          `Group: ${group.name}`,
          `IsMain: ${input.isMain}`,
          `Container: ${containerName}`,
          `Duration: ${duration}ms`,
          `Exit Code: ${code}`,
          `Had Streaming Output: ${hadStreamingOutput}`,
          `Stdout Truncated: ${stdoutTruncated}`,
          `Stderr Truncated: ${stderrTruncated}`,
          ``,
        ];

        if (isVerbose) {
          lines.push(
            `=== Input ===`,
            JSON.stringify(input, null, 2),
            ``,
            `=== Container Args ===`,
            containerArgs.join(' '),
            ``,
            `=== Mounts ===`,
            mounts
              .map(
                (m) =>
                  `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
              )
              .join('\n'),
            ``,
            `=== Stderr${stderrTruncated ? ' (TRUNCATED)' : ''} ===`,
            stderr,
            ``,
            `=== Stdout${stdoutTruncated ? ' (TRUNCATED)' : ''} ===`,
            stdout,
          );
        } else {
          lines.push(
            `=== Input Summary ===`,
            `Prompt length: ${input.prompt.length} chars`,
            `Session ID: ${input.sessionId || 'new'}`,
            ``,
            `=== Mounts ===`,
            mounts
              .map((m) => `${m.containerPath}${m.readonly ? ' (ro)' : ''}`)
              .join('\n'),
            ``,
            `=== Stderr Tail${stderrTail.truncated ? ' (TRUNCATED)' : ''} ===`,
            stderrTail.truncated
              ? `[... ${stderrTail.totalChars - stderrTail.content.length} chars omitted ...]\n${stderrTail.content}`
              : stderrTail.content,
            ``,
            `=== Stdout Tail${stdoutTail.truncated ? ' (TRUNCATED)' : ''} ===`,
            stdoutTail.truncated
              ? `[... ${stdoutTail.totalChars - stdoutTail.content.length} chars omitted ...]\n${stdoutTail.content}`
              : stdoutTail.content,
          );
        }

        fs.writeFileSync(timeoutLog, lines.join('\n'));

        // Timeout after output = idle cleanup, not failure.
        // The agent already sent its response; this is just the
        // container being reaped after the idle period expired.
        if (hadStreamingOutput) {
          logger.info(
            { group: group.name, containerName, duration, code },
            'Container timed out after output (idle cleanup)',
          );
          outputChain.then(() => {
            resolve({
              status: 'success',
              result: null,
              newSessionId,
            });
          });
          return;
        }

        logger.error(
          { group: group.name, containerName, duration, code },
          'Container timed out with no output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container timed out after ${configTimeout}ms`,
        });
        return;
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const logFile = path.join(logsDir, `container-${timestamp}.log`);
      const isVerbose = process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace';
      const stderrTail = tail(stderr);
      const stdoutTail = tail(stdout);

      const logLines = [
        `=== Container Run Log ===`,
        `Timestamp: ${new Date().toISOString()}`,
        `Group: ${group.name}`,
        `IsMain: ${input.isMain}`,
        `Duration: ${duration}ms`,
        `Exit Code: ${code}`,
        `Stdout Truncated: ${stdoutTruncated}`,
        `Stderr Truncated: ${stderrTruncated}`,
        ``,
      ];

      const isError = code !== 0;

      if (isVerbose || isError) {
        logLines.push(
          `=== Input ===`,
          JSON.stringify(input, null, 2),
          ``,
          `=== Container Args ===`,
          containerArgs.join(' '),
          ``,
          `=== Mounts ===`,
          mounts
            .map(
              (m) =>
                `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
            )
            .join('\n'),
          ``,
          `=== Stderr${stderrTruncated ? ' (TRUNCATED)' : ''} ===`,
          stderr,
          ``,
          `=== Stdout${stdoutTruncated ? ' (TRUNCATED)' : ''} ===`,
          stdout,
        );
      } else {
        logLines.push(
          `=== Input Summary ===`,
          `Prompt length: ${input.prompt.length} chars`,
          `Session ID: ${input.sessionId || 'new'}`,
          ``,
          `=== Mounts ===`,
          mounts
            .map((m) => `${m.containerPath}${m.readonly ? ' (ro)' : ''}`)
            .join('\n'),
          ``,
          `=== Stderr Tail${stderrTail.truncated ? ' (TRUNCATED)' : ''} ===`,
          stderrTail.truncated
            ? `[... ${stderrTail.totalChars - stderrTail.content.length} chars omitted ...]\n${stderrTail.content}`
            : stderrTail.content,
          ``,
          `=== Stdout Tail${stdoutTail.truncated ? ' (TRUNCATED)' : ''} ===`,
          stdoutTail.truncated
            ? `[... ${stdoutTail.totalChars - stdoutTail.content.length} chars omitted ...]\n${stdoutTail.content}`
            : stdoutTail.content,
          ``,
        );
      }

      fs.writeFileSync(logFile, logLines.join('\n'));
      logger.debug({ logFile, verbose: isVerbose }, 'Container log written');

      if (code !== 0 && onOutput && hadStreamingOutput) {
        logger.warn(
          { group: group.name, containerName, code, duration, newSessionId },
          'Container exited non-zero after streaming output; treating run as completed',
        );
        outputChain.then(() => {
          resolve({
            status: 'success',
            result: null,
            newSessionId,
          });
        });
        return;
      }

      if (code !== 0) {
        logger.error(
          {
            group: group.name,
            code,
            duration,
            stderr,
            stdout,
            logFile,
          },
          'Container exited with error',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container exited with code ${code}: ${stderr.slice(-200)}`,
        });
        return;
      }

      // Streaming mode: wait for output chain to settle, return completion marker
      if (onOutput) {
        outputChain.then(() => {
          logger.info(
            { group: group.name, duration, newSessionId },
            'Container completed (streaming mode)',
          );
          resolve({
            status: 'success',
            result: null,
            newSessionId,
          });
        });
        return;
      }

      // Legacy mode: parse the last output marker pair from accumulated stdout
      try {
        // Extract JSON between sentinel markers for robust parsing
        const startIdx = stdout.indexOf(OUTPUT_START_MARKER);
        const endIdx = stdout.indexOf(OUTPUT_END_MARKER);

        let jsonLine: string;
        if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
          jsonLine = stdout
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
        } else {
          // Fallback: last non-empty line (backwards compatibility)
          const lines = stdout.trim().split('\n');
          jsonLine = lines[lines.length - 1];
        }

        const output: ContainerOutput = JSON.parse(jsonLine);

        logger.info(
          {
            group: group.name,
            duration,
            status: output.status,
            hasResult: !!output.result,
          },
          'Container completed',
        );

        resolve(output);
      } catch (err) {
        logger.error(
          {
            group: group.name,
            stdout,
            stderr,
            error: err,
          },
          'Failed to parse container output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Failed to parse container output: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

    container.on('error', (err) => {
      finishLiveLog(group.folder, null);
      clearTimeout(timeout);
      logger.error({ group: group.name, containerName, error: err }, 'Container spawn error');
      resolve({
        status: 'error',
        result: null,
        error: `Container spawn error: ${err.message}`,
      });
    });
  });
}

export function writeTasksSnapshot(
  groupFolder: string,
  isMain: boolean,
  tasks: Array<{
    id: string;
    groupFolder: string;
    prompt: string;
    schedule_type: string;
    schedule_value: string;
    status: string;
    next_run: string | null;
  }>,
): void {
  // Write filtered tasks to the group's IPC directory
  const groupIpcDir = path.join(DATA_DIR, 'ipc', groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // Main sees all tasks, others only see their own
  const filteredTasks = isMain
    ? tasks
    : tasks.filter((t) => t.groupFolder === groupFolder);

  const tasksFile = path.join(groupIpcDir, 'current_tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify(filteredTasks, null, 2));
}

export interface AvailableGroup {
  jid: string;
  name: string;
  lastActivity: string;
  isRegistered: boolean;
}

/**
 * Write available groups snapshot for the container to read.
 * Only main group can see all available groups (for activation).
 * Non-main groups only see their own registration status.
 */
export function writeGroupsSnapshot(
  groupFolder: string,
  isMain: boolean,
  groups: AvailableGroup[],
  registeredJids: Set<string>,
): void {
  const groupIpcDir = path.join(DATA_DIR, 'ipc', groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // Main sees all groups; others see nothing (they can't activate groups)
  const visibleGroups = isMain ? groups : [];

  const groupsFile = path.join(groupIpcDir, 'available_groups.json');
  fs.writeFileSync(
    groupsFile,
    JSON.stringify(
      {
        groups: visibleGroups,
        lastSync: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}
