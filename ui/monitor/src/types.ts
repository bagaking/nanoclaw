export type ApiChannel = {
  name: string;
  connected: boolean;
};

export type ApiChat = {
  jid: string;
  name: string;
  last_message_time: string;
};

export type ApiMessage = {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me: boolean;
  is_bot_message: boolean;
};

export type ApiChatsResponse = {
  chats: ApiChat[];
  registeredJids: string[];
  channel: ApiChannel | null;
};

export type ApiMessagesResponse = {
  messages: ApiMessage[];
};

export type ApiLogsListResponse = {
  groupFolder: string;
  files: Array<{ file: string; mtimeMs: number; size: number }>;
};

export type ApiLogsTailResponse = {
  groupFolder: string;
  file: string;
  bytes: number;
  content: string;
};

export type ApiLiveContainerLog = {
  groupFolder: string;
  containerName: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  active: boolean;
  truncated: boolean;
  content: string;
};

export type ApiLogsLatestResponse = {
  groupFolder: string;
  source: 'live' | 'file';
  file?: string;
  bytes: number;
  content: string;
  live?: ApiLiveContainerLog;
};

export type ViewMode = 'messages' | 'logs';
