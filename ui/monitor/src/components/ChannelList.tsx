import React, { useMemo } from 'react';
import { ApiChat } from '../types';
import { Search, MessageSquare, ShieldCheck, User } from 'lucide-react';
import { motion } from 'framer-motion';

interface ChannelListProps {
  chats: ApiChat[];
  registeredJids: Set<string>;
  selectedJid: string | null;
  onSelect: (jid: string) => void;
  searchTerm: string;
  onSearchChange: (term: string) => void;
}

export function ChannelList({
  chats,
  registeredJids,
  selectedJid,
  onSelect,
  searchTerm,
  onSearchChange,
}: ChannelListProps) {
  const filteredChats = useMemo(() => {
    const term = searchTerm.toLowerCase();
    return chats.filter(
      (c) =>
        (c.name || '').toLowerCase().includes(term) ||
        (c.jid || '').toLowerCase().includes(term)
    );
  }, [chats, searchTerm]);

  return (
    <div className="flex w-64 flex-col bg-[#2b2d31] flex-shrink-0 select-none">
      <div className="h-12 shadow-md flex items-center px-3 border-b border-[#1f2023] bg-[#2b2d31] z-10">
        <button className="flex items-center justify-between w-full hover:bg-[#35373c] px-2 py-1 rounded transition-colors group">
            <span className="font-bold text-white text-[15px]">NanoClaw</span>
            <span className="text-[#949ba4] group-hover:text-white transition-colors">⌄</span>
        </button>
      </div>
      
      <div className="flex-1 overflow-y-auto pt-4 space-y-[2px] custom-scrollbar px-2">
        <div className="px-2 mb-2">
            <div className="relative group">
                <input
                    value={searchTerm}
                    onChange={(e) => onSearchChange(e.target.value)}
                    placeholder="Search conversations"
                    className="w-full bg-[#1e1f22] text-[#dbdee1] text-xs rounded-sm py-[6px] pl-2 pr-6 outline-none placeholder:text-[#949ba4] transition-all focus:bg-[#020202]/20"
                />
                <Search className="absolute right-2 top-1.5 h-3.5 w-3.5 text-[#949ba4] group-focus-within:hidden" />
            </div>
        </div>

        <div className="text-[12px] font-bold text-[#949ba4] uppercase tracking-wide px-2 pt-4 pb-2 flex items-center justify-between">
            <span>Direct Messages</span>
            <button className="text-[#dbdee1] hover:text-white transition-colors text-lg">+</button>
        </div>

        {filteredChats.length === 0 && (
            <div className="text-center text-[#949ba4] text-xs mt-8 italic">
                No conversations found
            </div>
        )}

        {filteredChats.map((chat) => {
          const isActive = chat.jid === selectedJid;
          const isRegistered = registeredJids.has(chat.jid);
          
          return (
            <motion.button
              whileTap={{ scale: 0.98 }}
              key={chat.jid}
              onClick={() => onSelect(chat.jid)}
              className={`group relative flex w-full items-center gap-3 rounded-md px-2 py-1.5 transition-all duration-75 ${
                isActive
                  ? 'bg-[#404249] text-white'
                  : 'text-[#949ba4] hover:bg-[#35373c] hover:text-[#dbdee1]'
              }`}
            >
              <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#313338] text-white overflow-hidden">
                 {/* Better avatar placeholder */}
                 <div className={`h-full w-full flex items-center justify-center text-xs font-bold ${isActive ? 'bg-[#5865f2]' : 'bg-[#404249]'}`}>
                    {chat.name ? chat.name[0].toUpperCase() : <User size={16} />}
                 </div>
                 {isRegistered && (
                     <div className="absolute -bottom-0.5 -right-0.5 bg-green-500 rounded-full p-[2px] border-2 border-[#2b2d31]">
                        <ShieldCheck size={8} className="text-white" />
                     </div>
                 )}
              </div>
              
              <div className="flex-1 min-w-0 text-left">
                <div className={`truncate text-sm font-medium ${isActive ? 'text-white' : 'text-[#949ba4] group-hover:text-[#dbdee1]'}`}>
                  {chat.name || chat.jid}
                </div>
                <div className="truncate text-[11px] text-[#949ba4] opacity-70 group-hover:opacity-100 transition-opacity">
                    {chat.jid.split('@')[0]}
                </div>
              </div>

              {isActive && (
                  <div className="absolute left-[-8px] top-1/2 -translate-y-1/2 w-1 h-8 bg-white rounded-r-full"></div>
              )}
            </motion.button>
          );
        })}
      </div>
      
      {/* User Area */}
      <div className="p-[8px] bg-[#232428] flex items-center gap-2 mt-auto">
         <div className="relative group cursor-pointer">
             <div className="h-8 w-8 rounded-full bg-yellow-600 flex items-center justify-center text-xs font-bold text-white overflow-hidden ring-offset-2 ring-offset-[#232428] transition-all group-hover:ring-2 ring-yellow-500">
                NC
             </div>
             <div className="absolute bottom-0 right-0 h-3 w-3 bg-green-500 border-[3px] border-[#232428] rounded-full"></div>
         </div>
         <div className="flex-1 min-w-0">
             <div className="text-[13px] font-bold text-white truncate leading-tight">NanoClaw User</div>
             <div className="text-[11px] text-[#b5bac1] truncate leading-tight">#0001</div>
         </div>
         <div className="flex items-center gap-0.5 text-[#b5bac1]">
             <button className="p-1.5 hover:bg-[#3f4147] rounded transition-colors"><MessageSquare size={16} /></button>
             <button className="p-1.5 hover:bg-[#3f4147] rounded transition-colors"><ShieldCheck size={16} /></button>
         </div>
      </div>
    </div>
  );
}
