import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  ASSISTANT_NAME,
  DATA_DIR,
  FEISHU_REACTION_DONE,
  FEISHU_REACTION_WORK,
  IDLE_TIMEOUT,
  MAIN_GROUP_FOLDER,
  MODEL_BLOCKLIST,
  MODEL_COST_GUARD_DYNAMIC_LOOKBACK,
  MODEL_COST_GUARD_DYNAMIC_MULTIPLIER,
  MODEL_COST_GUARD_DYNAMIC_QUANTILE,
  MODEL_COST_GUARD_MARGIN,
  MODEL_COST_GUARD_MODEL_RESERVES,
  MODEL_COST_GUARD_MODELS,
  MODEL_COST_GUARD_THRESHOLD,
  POLL_INTERVAL,
  TRIGGER_PATTERN,
} from './config.js';
import { WhatsAppChannel } from './channels/whatsapp.js';
import { FeishuChannel } from './channels/feishu.js';
import { TelegramChannel } from './channels/telegram.js';
import { NANOCLAW_CHANNEL, TELEGRAM_BOT_TOKEN } from './config.js';
import {
  ContainerOutput,
  runContainerAgent,
  writeGroupsSnapshot,
  writeTasksSnapshot,
} from './container-runner.js';
import {
  getAllChats,
  getAllRegisteredGroups,
  getAllSessions,
  getAllTasks,
  getMessagesSince,
  getNewMessages,
  getRouterState,
  initDatabase,
  setRegisteredGroup,
  setRouterState,
  setSession,
  storeChatMetadata,
  storeMessage,
  storeMessageDirect,
} from './db.js';
import { GroupQueue } from './group-queue.js';
import { startIpcWatcher } from './ipc.js';
import { startMonitorServer } from './monitor-ui.js';
import { formatMessages, formatOutbound } from './router.js';
import { startSchedulerLoop } from './task-scheduler.js';
import { NewMessage, RegisteredGroup } from './types.js';
import { logger } from './logger.js';

// Re-export for backwards compatibility during refactor
export { escapeXml, formatMessages } from './router.js';

let lastTimestamp = '';
let sessions: Record<string, string> = {};
let registeredGroups: Record<string, RegisteredGroup> = {};
let lastAgentTimestamp: Record<string, string> = {};
let messageLoopRunning = false;

let channel: import('./types.js').Channel | undefined = undefined;
const queue = new GroupQueue();
const MAX_OUTPUT_TOKENS_ERROR_RE =
  /API Error:\s*Claude's response exceeded the \d+ output token maximum/i;
const MAX_OUTPUT_FALLBACK_MESSAGE = [
  '输出过长导致本轮失败。',
  '我会在下一轮使用全新会话重试，并要求精简回复 + 大内容写入 deliverables。',
  '请回复“继续”触发重试。',
].join('\n');
const FORCE_FRESH_SESSION_GROUPS_KEY = 'force_fresh_session_groups';
let forceFreshSessionGroups = new Set<string>();

// Track which inbound message (by message_id) is currently being worked on,
// so we can update Feishu reactions when a query finishes.
const pendingFeishuWorkMessageIds = new Map<string, string[]>();

async function markFeishuWorkStarted(
  activeChannel: import('./types.js').Channel,
  chatJid: string,
  messageId: string | undefined,
): Promise<void> {
  if (!messageId) return;
  if (activeChannel.name !== 'feishu') return;

  // Always enqueue so we can "finish" even if the reaction API call fails.
  const q = pendingFeishuWorkMessageIds.get(chatJid) || [];
  q.push(messageId);
  pendingFeishuWorkMessageIds.set(chatJid, q);

  if (typeof activeChannel.addReaction !== 'function') return;
  try {
    await activeChannel.addReaction(messageId, FEISHU_REACTION_WORK);
  } catch (err) {
    logger.warn({ err, chatJid, messageId }, 'Failed to add Feishu work reaction');
  }
}

async function markFeishuWorkFinished(
  activeChannel: import('./types.js').Channel,
  chatJid: string,
  outcome: 'success' | 'error',
): Promise<void> {
  if (activeChannel.name !== 'feishu') return;
  const q = pendingFeishuWorkMessageIds.get(chatJid);
  const messageId = q?.shift();
  if (!messageId) return;
  if (q && q.length === 0) pendingFeishuWorkMessageIds.delete(chatJid);

  if (typeof activeChannel.addReaction === 'function') {
    try {
      // Mark completion. We use the same "done" emoji even for errors, since
      // the user-visible intent is "finished processing". Debug via logs if needed.
      await activeChannel.addReaction(messageId, FEISHU_REACTION_DONE);
    } catch (err) {
      logger.warn({ err, chatJid, messageId, outcome }, 'Failed to add Feishu done reaction');
    }
  }

  if (typeof activeChannel.removeOwnReactionByEmoji === 'function') {
    try {
      await activeChannel.removeOwnReactionByEmoji(messageId, FEISHU_REACTION_WORK);
    } catch (err) {
      logger.warn({ err, chatJid, messageId, outcome }, 'Failed to remove Feishu work reaction');
    }
  }
}

function loadState(): void {
  lastTimestamp = getRouterState('last_timestamp') || '';
  const agentTs = getRouterState('last_agent_timestamp');
  const forceFreshSessionGroupsRaw = getRouterState(FORCE_FRESH_SESSION_GROUPS_KEY);
  try {
    lastAgentTimestamp = agentTs ? JSON.parse(agentTs) : {};
  } catch {
    logger.warn('Corrupted last_agent_timestamp in DB, resetting');
    lastAgentTimestamp = {};
  }
  try {
    const parsed = forceFreshSessionGroupsRaw
      ? (JSON.parse(forceFreshSessionGroupsRaw) as string[])
      : [];
    forceFreshSessionGroups = new Set(
      Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string' && item.trim()) : [],
    );
  } catch {
    logger.warn('Corrupted force_fresh_session_groups in DB, resetting');
    forceFreshSessionGroups = new Set();
  }
  sessions = getAllSessions();
  registeredGroups = getAllRegisteredGroups();
  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

function saveState(): void {
  setRouterState('last_timestamp', lastTimestamp);
  setRouterState(
    'last_agent_timestamp',
    JSON.stringify(lastAgentTimestamp),
  );
  setRouterState(
    FORCE_FRESH_SESSION_GROUPS_KEY,
    JSON.stringify(Array.from(forceFreshSessionGroups)),
  );
}

function markFreshSessionRequired(groupFolder: string): void {
  if (forceFreshSessionGroups.has(groupFolder)) return;
  forceFreshSessionGroups.add(groupFolder);
  saveState();
}

function clearFreshSessionRequirement(groupFolder: string): void {
  if (!forceFreshSessionGroups.delete(groupFolder)) return;
  saveState();
}

function registerGroup(jid: string, group: RegisteredGroup): void {
  registeredGroups[jid] = group;
  setRegisteredGroup(jid, group);

  // Create group folder
  const groupDir = path.join(DATA_DIR, '..', 'groups', group.folder);
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  logger.info(
    { jid, name: group.name, folder: group.folder },
    'Group registered',
  );
}

async function sendBotMessage(chatJid: string, text: string): Promise<void> {
  if (!channel) {
    throw new Error('Channel not initialized');
  }

  await channel.sendMessage(chatJid, text);

  // WhatsApp echoes outgoing messages back via messages.upsert (fromMe=true),
  // so we skip manual persistence there to avoid duplicates in the DB/UI.
  if (channel.name === 'whatsapp') return;

  const now = new Date().toISOString();
  const content = `${ASSISTANT_NAME}: ${text}`; // Matches Telegram/Feishu channel behavior.

  try {
    storeChatMetadata(chatJid, now);
    storeMessageDirect({
      id: `bot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      chat_jid: chatJid,
      sender: 'nanoclaw-bot',
      sender_name: ASSISTANT_NAME,
      content,
      timestamp: now,
      is_from_me: true,
      is_bot_message: true,
    });
  } catch (err) {
    logger.warn({ err, chatJid }, 'Failed to persist outbound bot message');
  }
}

/**
 * Get available groups list for the agent.
 * Returns groups ordered by most recent activity.
 */
export function getAvailableGroups(): import('./container-runner.js').AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));

  return chats
    .filter((c) => c.jid !== '__group_sync__' && c.jid.endsWith('@g.us'))
    .map((c) => ({
      jid: c.jid,
      name: c.name,
      lastActivity: c.last_message_time,
      isRegistered: registeredJids.has(c.jid),
    }));
}

/** @internal - exported for testing */
export function _setRegisteredGroups(groups: Record<string, RegisteredGroup>): void {
  registeredGroups = groups;
}

/**
 * Process all pending messages for a group.
 * Called by the GroupQueue when it's this group's turn.
 */
async function processGroupMessages(chatJid: string): Promise<boolean> {
  const group = registeredGroups[chatJid];
  if (!group) return true;

  const isMainGroup = group.folder === MAIN_GROUP_FOLDER;

  const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
  const missedMessages = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);

  if (missedMessages.length === 0) return true;

  // For non-main groups, check if trigger is required and present
  if (!isMainGroup && group.requiresTrigger !== false) {
    const hasTrigger = missedMessages.some((m) =>
      TRIGGER_PATTERN.test(m.content.trim()),
    );
    if (!hasTrigger) return true;
  }

  const prompt = formatMessages(missedMessages);

  // Advance cursor so the piping path in startMessageLoop won't re-fetch
  // these messages. Save the old cursor so we can roll back on error.
  const previousCursor = lastAgentTimestamp[chatJid] || '';
  lastAgentTimestamp[chatJid] =
    missedMessages[missedMessages.length - 1].timestamp;
  saveState();

  logger.info(
    { group: group.name, messageCount: missedMessages.length },
    'Processing messages',
  );

  // Track idle timer for closing stdin when agent is idle
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug({ group: group.name }, 'Idle timeout, closing container stdin');
      queue.closeStdin(chatJid);
    }, IDLE_TIMEOUT);
  };

  // 使用当前通道而不是硬编码的 whatsapp 变量
  // 注意：这里我们需要访问 main 函数中创建的 channel 变量，或者通过其他方式获取它
  // 为了简单起见，我们暂时假设通道已全局可用（这不是最佳实践，但在这种情况下是可接受的）
  let hadError = false;
  let outputSentToUser = false;
  let feishuDoneMarked = false;
  let maxOutputFailureHandled = false;

  // 检查通道是否已定义
  if (!channel) {
    logger.error('Channel not initialized');
    return false;
  }
  const activeChannel = channel;

  // 检查通道是否支持 typing 方法
  if ('setTyping' in activeChannel) {
    await (activeChannel as any).setTyping(chatJid, true);
  }

  // Reaction: mark "work started" on the triggering message.
  await markFeishuWorkStarted(
    activeChannel,
    chatJid,
    missedMessages[missedMessages.length - 1]?.id,
  );

  const output = await runAgent(group, prompt, chatJid, async (result) => {
    // Streaming output callback — called for each agent result
    if (result.result) {
      const raw = typeof result.result === 'string' ? result.result : JSON.stringify(result.result);
      // Strip <internal>...</internal> blocks — agent uses these for internal reasoning
      const text = raw.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
      logger.info({ group: group.name }, `Agent output: ${raw.slice(0, 200)}`);
      if (text && MAX_OUTPUT_TOKENS_ERROR_RE.test(text)) {
        if (!maxOutputFailureHandled) {
          maxOutputFailureHandled = true;
          markFreshSessionRequired(group.folder);
          queue.closeStdin(chatJid);
          logger.warn(
            {
              group: group.name,
              chatJid,
              groupFolder: group.folder,
            },
            'Output-token-limit error detected; ending current round and requiring fresh session next round',
          );
          await sendBotMessage(chatJid, MAX_OUTPUT_FALLBACK_MESSAGE);
          outputSentToUser = true;
          hadError = true;
          if (!feishuDoneMarked) {
            await markFeishuWorkFinished(activeChannel, chatJid, 'error');
            feishuDoneMarked = true;
          }
        }
        resetIdleTimer();
        return;
      }
      if (text) {
        await sendBotMessage(chatJid, text);
        outputSentToUser = true;
        // Mark done as soon as we deliver a visible response to avoid
        // waiting for the long-lived query stream to fully close.
        if (!feishuDoneMarked) {
          await markFeishuWorkFinished(activeChannel, chatJid, 'success');
          feishuDoneMarked = true;
        }
      }
      // Only reset idle timer on actual results, not session-update markers (result: null)
      resetIdleTimer();
    }

    // A session-update marker (result:null) is emitted after each query ends.
    // Use it to mark "done" and remove the work reaction promptly.
    if (result.status === 'success' && result.result === null) {
      if (!feishuDoneMarked) {
        await markFeishuWorkFinished(activeChannel, chatJid, 'success');
        feishuDoneMarked = true;
      }
    }

    if (result.status === 'error') {
      hadError = true;
      if (!feishuDoneMarked) {
        await markFeishuWorkFinished(activeChannel, chatJid, 'error');
        feishuDoneMarked = true;
      }
    }
  });

  if ('setTyping' in activeChannel) {
    await (activeChannel as any).setTyping(chatJid, false);
  }

  if (idleTimer) clearTimeout(idleTimer);
  // Fallback reaction completion for query endings that do not emit a
  // result:null session-update marker (e.g. close sentinel consumed mid-query).
  if (!feishuDoneMarked) {
    await markFeishuWorkFinished(
      activeChannel,
      chatJid,
      output === 'error' || hadError ? 'error' : 'success',
    );
    feishuDoneMarked = true;
  }

  if (output === 'error' || hadError) {
    // If we already sent output to the user, don't roll back the cursor —
    // the user got their response and re-processing would send duplicates.
    if (outputSentToUser) {
      logger.warn({ group: group.name }, 'Agent error after output was sent, skipping cursor rollback to prevent duplicates');
      return true;
    }
    // Roll back cursor so retries can re-process these messages
    lastAgentTimestamp[chatJid] = previousCursor;
    saveState();
    logger.warn({ group: group.name }, 'Agent error, rolled back message cursor for retry');
    return false;
  }

  return true;
}

async function runAgent(
  group: RegisteredGroup,
  prompt: string,
  chatJid: string,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<'success' | 'error'> {
  const isMain = group.folder === MAIN_GROUP_FOLDER;
  const forceFreshSession = forceFreshSessionGroups.has(group.folder);
  const sessionId = forceFreshSession ? undefined : sessions[group.folder];
  if (forceFreshSession) {
    logger.warn(
      { group: group.name, groupFolder: group.folder },
      'Fresh session is required for this round after previous output-token-limit failure',
    );
  }

  // Update tasks snapshot for container to read (filtered by group)
  const tasks = getAllTasks();
  writeTasksSnapshot(
    group.folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      status: t.status,
      next_run: t.next_run,
    })),
  );

  // Update available groups snapshot (main group only can see all groups)
  const availableGroups = getAvailableGroups();
  writeGroupsSnapshot(
    group.folder,
    isMain,
    availableGroups,
    new Set(Object.keys(registeredGroups)),
  );

  // Wrap onOutput to track session ID from streamed results
  const wrappedOnOutput = onOutput
    ? async (output: ContainerOutput) => {
        if (output.newSessionId) {
          sessions[group.folder] = output.newSessionId;
          setSession(group.folder, output.newSessionId);
          clearFreshSessionRequirement(group.folder);
        }
        await onOutput(output);
      }
    : undefined;

  try {
    const output = await runContainerAgent(
      group,
      {
        prompt,
        sessionId,
        groupFolder: group.folder,
        chatJid,
        isMain,
        modelPolicy: {
          blockedModels: MODEL_BLOCKLIST,
          costGuardModels: MODEL_COST_GUARD_MODELS,
          costGuardThreshold: MODEL_COST_GUARD_THRESHOLD,
          costGuardMargin: MODEL_COST_GUARD_MARGIN,
          costGuardModelReserves: MODEL_COST_GUARD_MODEL_RESERVES,
          costGuardDynamicLookback: MODEL_COST_GUARD_DYNAMIC_LOOKBACK,
          costGuardDynamicQuantile: MODEL_COST_GUARD_DYNAMIC_QUANTILE,
          costGuardDynamicMultiplier: MODEL_COST_GUARD_DYNAMIC_MULTIPLIER,
        },
      },
      (proc, containerName) => queue.registerProcess(chatJid, proc, containerName, group.folder),
      wrappedOnOutput,
    );

    if (output.newSessionId) {
      sessions[group.folder] = output.newSessionId;
      setSession(group.folder, output.newSessionId);
      clearFreshSessionRequirement(group.folder);
    }

    if (output.status === 'error') {
      logger.error(
        { group: group.name, error: output.error },
        'Container agent error',
      );
      return 'error';
    }

    return 'success';
  } catch (err) {
    logger.error({ group: group.name, err }, 'Agent error');
    return 'error';
  }
}

async function startMessageLoop(): Promise<void> {
  if (messageLoopRunning) {
    logger.debug('Message loop already running, skipping duplicate start');
    return;
  }
  messageLoopRunning = true;

  logger.info(`NanoClaw running (trigger: @${ASSISTANT_NAME})`);

  while (true) {
    try {
      const jids = Object.keys(registeredGroups);
      const { messages, newTimestamp } = getNewMessages(jids, lastTimestamp, ASSISTANT_NAME);

      if (messages.length > 0) {
        logger.info({ count: messages.length }, 'New messages');

        // Advance the "seen" cursor for all messages immediately
        lastTimestamp = newTimestamp;
        saveState();

        // Deduplicate by group
        const messagesByGroup = new Map<string, NewMessage[]>();
        for (const msg of messages) {
          const existing = messagesByGroup.get(msg.chat_jid);
          if (existing) {
            existing.push(msg);
          } else {
            messagesByGroup.set(msg.chat_jid, [msg]);
          }
        }

        for (const [chatJid, groupMessages] of messagesByGroup) {
          const group = registeredGroups[chatJid];
          if (!group) continue;

          const isMainGroup = group.folder === MAIN_GROUP_FOLDER;
          const needsTrigger = !isMainGroup && group.requiresTrigger !== false;

          // For non-main groups, only act on trigger messages.
          // Non-trigger messages accumulate in DB and get pulled as
          // context when a trigger eventually arrives.
          if (needsTrigger) {
            const hasTrigger = groupMessages.some((m) =>
              TRIGGER_PATTERN.test(m.content.trim()),
            );
            if (!hasTrigger) continue;
          }

          // Pull all messages since lastAgentTimestamp so non-trigger
          // context that accumulated between triggers is included.
          const allPending = getMessagesSince(
            chatJid,
            lastAgentTimestamp[chatJid] || '',
            ASSISTANT_NAME,
          );
          const messagesToSend =
            allPending.length > 0 ? allPending : groupMessages;
          const formatted = formatMessages(messagesToSend);

          if (queue.sendMessage(chatJid, formatted)) {
            logger.debug(
              { chatJid, count: messagesToSend.length },
              'Piped messages to active container',
            );
            // Reaction: mark "work started" on the newest inbound message we just piped.
            if (channel) {
              markFeishuWorkStarted(
                channel,
                chatJid,
                messagesToSend[messagesToSend.length - 1]?.id,
              ).catch(() => {});
            }
            lastAgentTimestamp[chatJid] =
              messagesToSend[messagesToSend.length - 1].timestamp;
            saveState();
            // Show typing indicator while the container processes the piped message
            if (channel && 'setTyping' in channel) {
              (channel as any).setTyping(chatJid, true);
            }
          } else {
            // No active container — enqueue for a new one
            queue.enqueueMessageCheck(chatJid);
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error in message loop');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

/**
 * Startup recovery: check for unprocessed messages in registered groups.
 * Handles crash between advancing lastTimestamp and processing messages.
 */
function recoverPendingMessages(): void {
  for (const [chatJid, group] of Object.entries(registeredGroups)) {
    const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
    const pending = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);
    if (pending.length > 0) {
      logger.info(
        { group: group.name, pendingCount: pending.length },
        'Recovery: found unprocessed messages',
      );
      queue.enqueueMessageCheck(chatJid);
    }
  }
}

function ensureContainerSystemRunning(): void {
  // 检查 Docker 是否正在运行
  try {
    execSync('docker info', { stdio: 'pipe' });
    logger.debug('Docker system already running');
  } catch {
    logger.error('Docker system is not running');
    console.error(
      '\n╔════════════════════════════════════════════════════════════════╗',
    );
    console.error(
      '║  FATAL: Docker system failed to start                          ║',
    );
    console.error(
      '║                                                                ║',
    );
    console.error(
      '║  Agents cannot run without Docker. To fix:                     ║',
    );
    console.error(
      '║  1. Install Docker from: https://www.docker.com/               ║',
    );
    console.error(
      '║  2. Start Docker Desktop or Docker Engine                     ║',
    );
    console.error(
      '║  3. Restart NanoClaw                                          ║',
    );
    console.error(
      '╚════════════════════════════════════════════════════════════════╝\n',
    );
    throw new Error('Docker system is required but failed to start');
  }

  // Kill and clean up orphaned NanoClaw containers from previous runs
  try {
    const output = execSync('docker ps --filter "name=nanoclaw-" --format "{{.Names}}"', {
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf-8',
    });
    const orphans = output.trim().split('\n').filter(n => n);
    for (const name of orphans) {
      try {
        execSync(`docker stop ${name}`, { stdio: 'pipe' });
      } catch { /* already stopped */ }
    }
    if (orphans.length > 0) {
      logger.info({ count: orphans.length, names: orphans }, 'Stopped orphaned containers');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to clean up orphaned containers');
  }
}

async function main(): Promise<void> {
  ensureContainerSystemRunning();
  initDatabase();
  logger.info('Database initialized');
  loadState();

  // 决定使用哪个通道
  const channelType = NANOCLAW_CHANNEL;

  if (channelType === 'feishu') {
    channel = new FeishuChannel({
      onMessage: (chatJid, msg) => storeMessage(msg),
      onChatMetadata: (chatJid, timestamp) => storeChatMetadata(chatJid, timestamp),
      registeredGroups: () => registeredGroups,
    });
  } else if (channelType === 'telegram') {
    channel = new TelegramChannel({
      onMessage: (chatJid, msg) => storeMessage(msg),
      onChatMetadata: (chatJid, timestamp) => storeChatMetadata(chatJid, timestamp),
      registeredGroups: () => registeredGroups,
      botToken: TELEGRAM_BOT_TOKEN,
    });
  } else {
    // 默认使用 WhatsApp
    channel = new WhatsAppChannel({
      onMessage: (chatJid, msg) => storeMessage(msg),
      onChatMetadata: (chatJid, timestamp) => storeChatMetadata(chatJid, timestamp),
      registeredGroups: () => registeredGroups,
    });
  }

  if (!channel) {
    throw new Error('Channel failed to initialize');
  }

  // Capture a stable reference for the rest of main(). The global `channel`
  // is used by the message loop, so we must NOT shadow it here.
  const activeChannel = channel;
  let monitor: ReturnType<typeof startMonitorServer> | undefined;

  // Graceful shutdown handlers
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received');
    await queue.shutdown(10000);
    if (monitor) {
      try {
        await monitor.close();
      } catch (err) {
        logger.warn({ err }, 'Failed to stop monitor UI');
      }
    }
    await activeChannel.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  monitor = startMonitorServer({
    getChannel: () => activeChannel,
  });

  // Connect channel
  await activeChannel.connect();

  // Start subsystems (independently of connection handler)
  startSchedulerLoop({
    registeredGroups: () => registeredGroups,
    getSessions: () => sessions,
    queue,
    onProcess: (groupJid, proc, containerName, groupFolder) => queue.registerProcess(groupJid, proc, containerName, groupFolder),
    sendMessage: async (jid, rawText) => {
      const text = formatOutbound(rawText);
      if (text) await sendBotMessage(jid, text);
    },
  });
  startIpcWatcher({
    sendMessage: (jid, text) => sendBotMessage(jid, text),
    registeredGroups: () => registeredGroups,
    registerGroup,
    syncGroupMetadata: async (force) => {
      // 只有 WhatsApp 支持 syncGroupMetadata
      if (activeChannel instanceof WhatsAppChannel) {
        await activeChannel.syncGroupMetadata(force);
      }
    },
    getAvailableGroups,
    writeGroupsSnapshot: (gf, im, ag, rj) => writeGroupsSnapshot(gf, im, ag, rj),
  });
  queue.setProcessMessagesFn(processGroupMessages);
  recoverPendingMessages();
  startMessageLoop();
}

// Guard: only run when executed directly, not when imported by tests
const isDirectRun =
  process.argv[1] &&
  new URL(import.meta.url).pathname === new URL(`file://${process.argv[1]}`).pathname;

if (isDirectRun) {
  main().catch((err) => {
    logger.error({ err }, 'Failed to start NanoClaw');
    process.exit(1);
  });
}
