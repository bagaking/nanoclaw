import { Client, WSClient, EventDispatcher, LoggerLevel } from '@larksuiteoapi/node-sdk';

import { FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_REACTION_GET } from '../config.js';
import { logger } from '../logger.js';
import { Channel, OnInboundMessage, OnChatMetadata, RegisteredGroup } from '../types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getReceiveIdType(jid: string): 'open_id' | 'chat_id' {
  if (jid.startsWith('oc_')) return 'chat_id';
  if (jid.startsWith('ou_')) return 'open_id';
  // Best-effort fallback. Callers should pass the right ID type.
  return 'open_id';
}

export interface FeishuChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  appId?: string;
  appSecret?: string;
}

export class FeishuChannel implements Channel {
  name = 'feishu';

  private client?: Client;
  private wsClient?: WSClient;
  private connected = false;
  private outgoingQueue: Array<{ jid: string; text: string }> = [];
  private flushing = false;

  private opts: FeishuChannelOpts;

  constructor(opts: FeishuChannelOpts) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    // 尝试从环境变量或配置文件读取 App ID 和 App Secret
    const appId = this.opts.appId || FEISHU_APP_ID;
    const appSecret = this.opts.appSecret || FEISHU_APP_SECRET;

    if (!appId || !appSecret) {
      logger.error('Feishu appId or appSecret not configured');
      return;
    }

    this.client = new Client({
      appId,
      appSecret,
    });

    // 使用长连接模式处理事件
    this.wsClient = new WSClient({
      appId,
      appSecret,
      loggerLevel: LoggerLevel.info,
    });

    const eventDispatcher = new EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        // IMPORTANT: never throw in event handlers; a throw would make the SDK
        // respond 500 and trigger retries.
        try {
          const chatId = data.message.chat_id;
          const messageId = data.message.message_id;
          const msgType =
            (data.message as any).message_type ||
            (data.message as any).msg_type ||
            'text';

          const rawContent = data.message.content;
          let text = '';
          if (typeof rawContent === 'string') {
            try {
              const parsed = JSON.parse(rawContent);
              if (parsed && typeof parsed.text === 'string') {
                text = parsed.text;
              } else {
                // Fallback: store raw JSON/string if it isn't a plain text payload.
                text = rawContent;
              }
            } catch {
              text = rawContent;
            }
          } else if (rawContent != null) {
            try {
              text = JSON.stringify(rawContent);
            } catch {
              text = String(rawContent);
            }
          }

          if (!text) text = `[${msgType}]`;

          const senderOpenId = data.sender?.sender_id?.open_id;
          const senderType = data.sender?.sender_type;
          const isBotMessage = senderType ? senderType !== 'user' : false;

          const now = new Date().toISOString();
          // 确保 chats 表中存在对应的记录
          this.opts.onChatMetadata(chatId, now);

          this.opts.onMessage(chatId, {
            id: messageId,
            chat_jid: chatId,
            sender: senderOpenId || 'unknown',
            sender_name: senderOpenId || 'Unknown',
            content: text,
            timestamp: now,
            is_from_me: false,
            is_bot_message: isBotMessage,
          });

          logger.debug({ chatId, messageId, msgType, senderType }, 'Feishu message received');

          // Reaction: acknowledge receipt
          // NOTE: emoji_type is the Feishu "reaction type" string, not necessarily a unicode emoji.
          // If the emoji doesn't exist or bot lacks permission, this will fail gracefully.
          this.addReaction?.(messageId, FEISHU_REACTION_GET).catch(() => {});
        } catch (err) {
          logger.error({ err }, 'Failed to handle Feishu event');
        }

        // 回复消息（可选）
        // await this.client.im.v1.message.create({
        //   params: { receive_id_type: 'chat_id' },
        //   data: {
        //     receive_id: chatId,
        //     content: JSON.stringify({ text: 'Hello!' }),
        //     msg_type: 'text',
        //   },
        // });
      },
    });

    logger.info('Starting Feishu WSClient (long connection mode)...');
    await this.wsClient.start({ eventDispatcher });

    // Long-connection must be fully established before returning — the
    // Feishu developer console may require an active connection for setup.
    // Note: WSClient auto-reconnects internally; we wait until the socket
    // is truly open instead of timing out and crashing the whole process.
    await this.waitUntilWsConnected();

    this.connected = true;
    logger.info('Connected to Feishu (long connection mode)');

    // 尝试刷新队列
    this.flushOutgoingQueue().catch((err) =>
      logger.error({ err }, 'Failed to flush outgoing queue'),
    );
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    // 飞书的 JID 应该是 chat_id，例如 oc_xxx 或 oc_xxx|c_xxx
    const normalized = text.trim();
    const payload = normalized || text;

    if (!this.connected) {
      this.outgoingQueue.push({ jid, text: payload });
      logger.info({ jid, length: payload.length, queueSize: this.outgoingQueue.length }, 'Feishu disconnected, message queued');
      return;
    }

    try {
      const sentAs = await this.sendMessagePreferCard(jid, payload);
      logger.info({ jid, length: payload.length, sentAs }, 'Message sent to Feishu');
    } catch (err) {
      // 如果发送失败，将消息加入队列
      this.outgoingQueue.push({ jid, text: payload });
      logger.warn({ jid, err, queueSize: this.outgoingQueue.length }, 'Failed to send, message queued');
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    // 飞书的 chat_id 通常以 oc_ 开头（群聊）或 ou_ 开头（用户 open_id）
    return jid.startsWith('oc_') || jid.startsWith('ou_');
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    try {
      this.wsClient?.close({ force: true });
    } catch (err) {
      logger.warn({ err }, 'Failed to close Feishu WSClient');
    }
  }

  private async flushOutgoingQueue(): Promise<void> {
    if (this.flushing || this.outgoingQueue.length === 0) return;
    this.flushing = true;
    try {
      logger.info({ count: this.outgoingQueue.length }, 'Flushing outgoing message queue');
      while (this.outgoingQueue.length > 0) {
        const item = this.outgoingQueue.shift()!;
        const sentAs = await this.sendMessagePreferCard(item.jid, item.text);
        logger.info({ jid: item.jid, length: item.text.length, sentAs }, 'Queued message sent');
      }
    } finally {
      this.flushing = false;
    }
  }

  private buildMarkdownCardContent(markdownText: string): string {
    const now = new Date();
    const footer = now.toLocaleTimeString('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    return JSON.stringify({
      config: {
        wide_screen_mode: true,
        enable_forward: true,
      },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'lark_md',
            content: markdownText,
          },
        },
        {
          tag: 'hr',
        },
        {
          tag: 'note',
          elements: [
            {
              tag: 'plain_text',
              content: `NanoClaw · ${footer}`,
            },
          ],
        },
      ],
    });
  }

  private toLarkMarkdown(text: string): string {
    const normalized = text.replace(/\r\n/g, '\n');
    const segments = normalized.split(/(```[\s\S]*?```)/g);
    return segments
      .map((segment) => {
        // Keep fenced code blocks untouched.
        if (segment.startsWith('```') && segment.endsWith('```')) return segment;

        // Convert WhatsApp-style *bold* into markdown **bold** in non-code segments.
        return segment.replace(
          /(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g,
          '**$1**',
        );
      })
      .join('');
  }

  private async sendMessagePreferCard(jid: string, text: string): Promise<'interactive' | 'text'> {
    if (!this.client) {
      throw new Error('Feishu client is not initialized');
    }
    const receiveIdType = getReceiveIdType(jid);
    const plainContent = text || ' ';
    const markdownContent = this.toLarkMarkdown(plainContent) || ' ';

    try {
      // Default: send as an untitled interactive card and render markdown in body.
      await this.client.im.message.create({
        params: {
          receive_id_type: receiveIdType,
        },
        data: {
          receive_id: jid,
          msg_type: 'interactive',
          content: this.buildMarkdownCardContent(markdownContent),
        },
      });
      return 'interactive';
    } catch (cardErr) {
      logger.warn(
        { jid, err: cardErr },
        'Failed to send Feishu interactive card, falling back to text',
      );

      await this.client.im.message.create({
        params: {
          receive_id_type: receiveIdType,
        },
        data: {
          receive_id: jid,
          msg_type: 'text',
          content: JSON.stringify({ text: plainContent }),
        },
      });
      return 'text';
    }
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    if (!this.client) return undefined;
    try {
      const res = await this.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: {
          reaction_type: {
            emoji_type: emojiType,
          },
        },
      });
      const reactionId = res.data?.reaction_id;
      logger.debug({ messageId, emojiType, reactionId }, 'Feishu reaction added');
      return reactionId;
    } catch (err) {
      logger.warn({ err, messageId, emojiType }, 'Failed to add Feishu reaction');
      return undefined;
    }
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.im.v1.messageReaction.delete({
        path: {
          message_id: messageId,
          reaction_id: reactionId,
        },
      });
      logger.debug({ messageId, reactionId }, 'Feishu reaction removed');
    } catch (err) {
      logger.warn({ err, messageId, reactionId }, 'Failed to remove Feishu reaction');
    }
  }

  async removeOwnReactionByEmoji(messageId: string, emojiType: string): Promise<void> {
    if (!this.client) return;
    try {
      let pageToken: string | undefined;
      for (let i = 0; i < 20; i++) {
        const res = await this.client.im.v1.messageReaction.list({
          path: { message_id: messageId },
          params: {
            page_size: 50,
            page_token: pageToken,
          },
        });
        const items = res.data?.items || [];
        const ours = items.filter(
          (item) =>
            item.reaction_type?.emoji_type === emojiType &&
            item.operator?.operator_type === 'app' &&
            item.reaction_id,
        );
        for (const item of ours) {
          await this.removeReaction(messageId, item.reaction_id!);
        }
        const hasMore = Boolean(res.data?.has_more);
        if (!hasMore) break;
        pageToken = res.data?.page_token;
        if (!pageToken) break;
      }
    } catch (err) {
      logger.warn({ err, messageId, emojiType }, 'Failed to remove own Feishu reactions by emoji');
    }
  }

  private async waitUntilWsConnected(timeoutMs?: number): Promise<void> {
    const start = Date.now();
    while (true) {
      // WSClient only sets wsInstance after the underlying socket opens.
      // It's a private field, but the SDK doesn't expose a public "ready" hook.
      const wsInstance = (this.wsClient as any)?.wsConfig?.getWSInstance?.();
      if (wsInstance) return;
      if (timeoutMs && Date.now() - start >= timeoutMs) {
        throw new Error(
          `Timed out waiting for Feishu WS connection after ${timeoutMs}ms`,
        );
      }
      await sleep(200);
    }
  }
}
