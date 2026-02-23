import React, { useEffect, useRef, useState } from 'react';
import { ApiMessage } from '../types';
import { motion, AnimatePresence } from 'framer-motion';
import { format, isToday, isYesterday, differenceInMinutes } from 'date-fns';
import { ChevronDown, ChevronUp } from 'lucide-react';

const formatDateLabel = (iso: string) => {
  const d = new Date(iso);
  if (isToday(d)) return `Today at ${format(d, 'HH:mm')}`;
  if (isYesterday(d)) return `Yesterday at ${format(d, 'HH:mm')}`;
  return format(d, 'MM/dd/yyyy HH:mm');
};

const getDayLabel = (iso: string) => {
    const d = new Date(iso);
    if (isToday(d)) return 'Today';
    if (isYesterday(d)) return 'Yesterday';
    return format(d, 'MMMM d, yyyy');
}

const TEXT_THRESHOLD = 600;

function CollapsibleText({ text, isBot }: { text: string, isBot: boolean }) {
    const [isExpanded, setIsExpanded] = useState(false);
    const shouldCollapse = text.length > TEXT_THRESHOLD;

    if (!shouldCollapse) {
        return <div className={`text-[13px] leading-[1.25rem] whitespace-pre-wrap ${isBot ? 'text-emerald-50/90' : 'text-[#dbdee1]'}`}>{text}</div>;
    }

    return (
        <div className="relative">
            <div className={`text-[13px] leading-[1.25rem] whitespace-pre-wrap transition-all duration-200 ${
                !isExpanded ? 'max-h-[120px] overflow-hidden mask-gradient' : ''
            } ${isBot ? 'text-emerald-50/90' : 'text-[#dbdee1]'}`}>
                {text}
            </div>
            <button 
                onClick={() => setIsExpanded(!isExpanded)}
                className={`mt-1 flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider transition-colors ${
                    isBot ? 'text-emerald-400 hover:text-emerald-300' : 'text-indigo-400 hover:text-indigo-300'
                }`}
            >
                {isExpanded ? (
                    <><ChevronUp size={12} /> Show Less</>
                ) : (
                    <><ChevronDown size={12} /> Show More ({text.length - TEXT_THRESHOLD} more chars)</>
                )}
            </button>
            {!isExpanded && (
                <div className="absolute bottom-0 left-0 w-full h-8 pointer-events-none bg-gradient-to-t from-inherit to-transparent"></div>
            )}
        </div>
    );
}

interface MessageViewProps {
  messages: ApiMessage[];
  loading: boolean;
  selectedJid: string | null;
}

export function MessageView({ messages, loading, selectedJid }: MessageViewProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  if (!selectedJid) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[#949ba4] animate-slide-up">
        <div className="mb-6 h-32 w-32 rounded-full bg-[#2b2d31] flex items-center justify-center">
            <img src="/nanoclaw-logo.png" alt="NanoClaw" className="w-20 h-20 opacity-30 grayscale hover:grayscale-0 transition-all duration-500" />
        </div>
        <div className="text-lg font-bold text-white mb-1">NanoClaw Monitor</div>
        <div className="text-xs text-[#b5bac1]">Select a conversation to begin.</div>
      </div>
    );
  }

  let lastDay = '';

  return (
    <div className="absolute inset-0 overflow-y-auto custom-scrollbar p-2 pr-1 bg-[#313338]">
      <AnimatePresence initial={false}>
        {messages.map((msg, idx) => {
          const dayLabel = getDayLabel(msg.timestamp);
          const showDivider = dayLabel !== lastDay;
          lastDay = dayLabel;

          const isMe = msg.is_from_me;
          const isBot = msg.is_bot_message;
          
          const prevMsg = idx > 0 ? messages[idx - 1] : null;
          const isGrouped = !showDivider && prevMsg && 
                            prevMsg.sender === msg.sender && 
                            prevMsg.is_bot_message === msg.is_bot_message &&
                            differenceInMinutes(new Date(msg.timestamp), new Date(prevMsg.timestamp)) < 5;

          const bgClass = isBot 
              ? 'bg-emerald-500/[0.05] hover:bg-emerald-500/[0.08] border-l-[2px] border-emerald-500/30' 
              : 'bg-indigo-500/[0.02] hover:bg-indigo-500/[0.05] border-l-[2px] border-transparent';

          if (isGrouped) {
              return (
                <motion.div 
                    key={msg.id || `${msg.timestamp}-${idx}`}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className={`group flex gap-3 pr-4 -mx-2 px-3 py-[1px] transition-colors relative ${bgClass}`}
                >
                    <div className="w-9 shrink-0 flex justify-end pr-2 select-none">
                        <span className="text-[9px] text-[#949ba4] opacity-0 group-hover:opacity-100 transition-opacity mt-1 font-medium">
                            {format(new Date(msg.timestamp), 'HH:mm')}
                        </span>
                    </div>
                    <div className="flex-1 min-w-0">
                        <CollapsibleText text={msg.content} isBot={isBot} />
                    </div>
                </motion.div>
              );
          }

          return (
            <React.Fragment key={msg.id || `${msg.timestamp}-${idx}`}>
              {showDivider && (
                <div className="flex items-center my-3 select-none px-4">
                  <div className="h-[1px] bg-[#3f4147] flex-1"></div>
                  <span className="px-2 text-[10px] font-bold text-[#949ba4] uppercase tracking-widest">{dayLabel}</span>
                  <div className="h-[1px] bg-[#3f4147] flex-1"></div>
                </div>
              )}
              
              <motion.div 
                initial={{ opacity: 0, x: -5 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.2 }}
                className={`group flex gap-3 pr-4 -mx-2 px-3 py-[4px] mt-1 transition-colors relative ${bgClass} ${!isGrouped && idx > 0 ? 'mt-2' : ''}`}
              >
                 <div className="mt-0.5 shrink-0">
                     <div className={`h-9 w-9 rounded-full flex items-center justify-center text-white font-bold text-xs shadow-md transition-transform group-hover:scale-105 ${
                         isMe ? 'bg-indigo-500' : isBot ? 'bg-emerald-600' : 'bg-[#5865f2]'
                     }`}>
                         {isMe ? 'YOU' : isBot ? 'NC' : (msg.sender_name ? msg.sender_name[0].toUpperCase() : '?')}
                     </div>
                 </div>

                 <div className="flex-1 min-w-0">
                     <div className="flex items-baseline gap-2 mb-0.5">
                         <span className={`text-[13px] font-bold hover:underline cursor-pointer transition-colors ${
                             isMe ? 'text-indigo-400' : isBot ? 'text-emerald-400' : 'text-white'
                         }`}>
                             {isMe ? 'You' : msg.sender_name || msg.sender}
                         </span>
                         {isBot && (
                             <span className="bg-[#5865f2] text-[8px] px-1 rounded-[2px] text-white font-bold uppercase leading-tight py-[0.5px] shadow-sm">
                                 BOT
                             </span>
                         )}
                         <span className="text-[10px] text-[#949ba4] font-medium">{formatDateLabel(msg.timestamp)}</span>
                     </div>
                     <CollapsibleText text={msg.content} isBot={isBot} />
                 </div>
              </motion.div>
            </React.Fragment>
          );
        })}
      </AnimatePresence>
      <div ref={bottomRef} className="h-6" />
    </div>
  );
}
