import TelegramBot from 'node-telegram-bot-api';
import { ASSISTANT_NAME } from '../config.js';
import { logger } from '../logger.js';
import { Channel, OnInboundMessage, OnChatMetadata, RegisteredGroup } from '../types.js';

export interface TelegramChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  botToken?: string;
}

export class TelegramChannel implements Channel {
  name = 'telegram';

  private bot?: TelegramBot;
  private connected = false;
  private outgoingQueue: Array<{ jid: string; text: string }> = [];
  private flushing = false;

  private opts: TelegramChannelOpts;

  constructor(opts: TelegramChannelOpts) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    const botToken = this.opts.botToken || process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      logger.error('Telegram bot token not configured');
      return;
    }

    this.bot = new TelegramBot(botToken, {
      polling: true,
    });

    this.bot.on('message', (msg) => {
      const chatId = String(msg.chat.id);
      const text = msg.text || '';

      this.opts.onMessage(chatId, {
        id: String(msg.message_id),
        chat_jid: chatId,
        sender: String(msg.from?.id),
        sender_name: msg.from?.first_name || 'Unknown',
        content: text,
        timestamp: new Date().toISOString(),
        is_from_me: false,
        is_bot_message: false,
      });
    });

    this.bot.on('polling_error', (error) => {
      logger.error({ error }, 'Telegram polling error');
    });

    this.connected = true;
    logger.info('Connected to Telegram');

    this.flushOutgoingQueue().catch((err) =>
      logger.error({ err }, 'Failed to flush outgoing queue'),
    );
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const prefixed = `${ASSISTANT_NAME}: ${text}`;

    if (!this.connected) {
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.info({ jid, length: prefixed.length, queueSize: this.outgoingQueue.length }, 'Telegram disconnected, message queued');
      return;
    }

    try {
      await this.bot?.sendMessage(jid, prefixed);
      logger.info({ jid, length: prefixed.length }, 'Message sent to Telegram');
    } catch (err) {
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.warn({ jid, err, queueSize: this.outgoingQueue.length }, 'Failed to send, message queued');
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    return !isNaN(Number(jid));
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.bot?.stopPolling();
  }

  private async flushOutgoingQueue(): Promise<void> {
    if (this.flushing || this.outgoingQueue.length === 0) return;
    this.flushing = true;
    try {
      logger.info({ count: this.outgoingQueue.length }, 'Flushing outgoing message queue');
      while (this.outgoingQueue.length > 0) {
        const item = this.outgoingQueue.shift()!;
        await this.bot?.sendMessage(item.jid, item.text);
        logger.info({ jid: item.jid, length: item.text.length }, 'Queued message sent');
      }
    } finally {
      this.flushing = false;
    }
  }
}