import React, { useState, useEffect } from 'react';
import { Sidebar } from './components/Sidebar';
import { ChannelList } from './components/ChannelList';
import { MessageView } from './components/MessageView';
import { LogView } from './components/LogView';
import { ApiChatsResponse, ApiMessagesResponse, ApiChat, ApiMessage, ViewMode } from './types';
import { Hash, FileText } from 'lucide-react';
import './style.css';

function App() {
  const [chats, setChats] = useState<ApiChat[]>([]);
  const [registeredJids, setRegisteredJids] = useState<Set<string>>(new Set());
  const [selectedJid, setSelectedJid] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [viewMode, setViewMode] = useState<ViewMode>('messages');
  const [messages, setMessages] = useState<ApiMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<{name: string, connected: boolean} | null>(null);

  // Poll for chats and status
  useEffect(() => {
    const fetchChats = async () => {
      try {
        const res = await fetch('/api/chats?limit=200');
        if (!res.ok) return;
        const data: ApiChatsResponse = await res.json();
        setChats(data.chats || []);
        setRegisteredJids(new Set(data.registeredJids || []));
        if (data.channel) {
            setConnectionStatus(data.channel);
        }
      } catch (err) {
        console.error('Failed to fetch chats', err);
      }
    };

    fetchChats();
    const interval = setInterval(fetchChats, 3000);
    return () => clearInterval(interval);
  }, []);

  // Poll for messages if a chat is selected
  useEffect(() => {
    if (!selectedJid || viewMode !== 'messages') return;

    const fetchMessages = async () => {
      try {
        const res = await fetch(`/api/messages?jid=${encodeURIComponent(selectedJid)}&limit=300`);
        if (!res.ok) return;
        const data: ApiMessagesResponse = await res.json();
        setMessages(data.messages || []);
        setLoadingMessages(false);
      } catch (err) {
        console.error('Failed to fetch messages', err);
        setLoadingMessages(false);
      }
    };

    setLoadingMessages(true);
    fetchMessages();
    const interval = setInterval(fetchMessages, 3000);
    return () => clearInterval(interval);
  }, [selectedJid, viewMode]);

  const handleSelectChat = (jid: string) => {
      setSelectedJid(jid);
      setMessages([]); // clear old messages temporarily
  };

  const activeChatName = chats.find(c => c.jid === selectedJid)?.name || selectedJid?.split('@')[0];

  return (
    <div className="flex h-full w-full overflow-hidden bg-[#313338] font-sans text-[#dbdee1]">
      <Sidebar />
      
      <ChannelList 
        chats={chats}
        registeredJids={registeredJids}
        selectedJid={selectedJid}
        onSelect={handleSelectChat}
        searchTerm={searchTerm}
        onSearchChange={setSearchTerm}
      />

      <div className="flex flex-1 flex-col min-w-0 bg-[#313338]">
        {/* Top Header */}
        <div className="flex h-12 items-center justify-between border-b border-[#26272d] px-4 shadow-sm">
            <div className="flex items-center gap-2 overflow-hidden">
                <Hash className="text-[#949ba4]" size={24} />
                <span className="font-bold text-white truncate">{activeChatName || 'Select a channel'}</span>
                {selectedJid && (
                    <div className="hidden md:block text-xs text-[#949ba4] truncate ml-2">
                        {selectedJid}
                    </div>
                )}
            </div>
            
            <div className="flex items-center gap-4">
                <div className="flex items-center gap-1 bg-[#1e1f22] rounded p-0.5">
                    <button 
                        onClick={() => setViewMode('messages')}
                        className={`px-3 py-1 rounded text-xs font-medium transition-colors ${viewMode === 'messages' ? 'bg-[#404249] text-white' : 'text-[#949ba4] hover:text-[#dbdee1]'}`}
                    >
                        Messages
                    </button>
                    <button 
                        onClick={() => setViewMode('logs')}
                        className={`px-3 py-1 rounded text-xs font-medium transition-colors ${viewMode === 'logs' ? 'bg-[#404249] text-white' : 'text-[#949ba4] hover:text-[#dbdee1]'}`}
                    >
                        Logs
                    </button>
                </div>

                {/* Connection Status Indicator */}
                <div className="flex items-center gap-2" title={connectionStatus ? `${connectionStatus.name}: ${connectionStatus.connected ? 'Connected' : 'Disconnected'}` : 'Connecting...'}>
                    <div className={`h-2.5 w-2.5 rounded-full ${connectionStatus?.connected ? 'bg-green-500' : 'bg-red-500'}`}></div>
                </div>
            </div>
        </div>

        {/* Main Content Area */}
        <div className="flex-1 overflow-hidden relative">
            {viewMode === 'messages' ? (
                <MessageView 
                    messages={messages} 
                    loading={loadingMessages} 
                    selectedJid={selectedJid} 
                />
            ) : (
                <LogView selectedJid={selectedJid} />
            )}
        </div>
      </div>
    </div>
  );
}

export default App;
