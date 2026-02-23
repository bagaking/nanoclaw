import React from 'react';
import { Home, Server, Settings, Plus, Compass } from 'lucide-react';
import { motion } from 'framer-motion';

export function Sidebar() {
  return (
    <div className="flex w-[72px] flex-col items-center bg-[#1e1f22] py-3 space-y-2 flex-shrink-0">
      <div className="group relative flex items-center justify-center">
        <div className="absolute left-0 h-8 w-1 scale-0 rounded-r-full bg-white transition-all duration-200 group-hover:scale-100 group-hover:h-5"></div>
        <motion.button 
          whileHover={{ borderRadius: '16px', backgroundColor: '#5865f2', color: 'white' }}
          className="flex h-12 w-12 items-center justify-center rounded-[24px] bg-[#313338] text-[#dbdee1] transition-all duration-200 overflow-hidden shadow-lg group"
        >
           <img src="/nanoclaw-icon.png" alt="NC" className="w-8 h-8 object-cover group-hover:opacity-0 absolute transition-opacity" onError={(e) => { e.currentTarget.style.display='none'; }} /> 
           <Home size={24} className="opacity-0 group-hover:opacity-100 transition-opacity" />
        </motion.button>
      </div>

      <div className="mx-auto h-[2px] w-8 rounded-lg bg-[#35363c]"></div>

      <div className="group relative flex items-center justify-center">
         <div className="absolute left-0 h-10 w-1 rounded-r-full bg-white transition-all duration-200"></div>
         <button className="flex h-12 w-12 items-center justify-center rounded-[16px] bg-[#5865f2] text-white transition-all duration-200 shadow-lg">
             <Server size={24} />
         </button>
      </div>
      
      <div className="group relative flex items-center justify-center">
        <div className="absolute left-0 h-2 w-1 scale-0 rounded-r-full bg-white transition-all duration-200 group-hover:scale-100 group-hover:h-5"></div>
        <button className="flex h-12 w-12 items-center justify-center rounded-[24px] bg-[#313338] text-[#23a559] transition-all duration-200 hover:rounded-[16px] hover:bg-[#23a559] hover:text-white shadow-md">
            <Plus size={24} />
        </button>
      </div>

      <div className="group relative flex items-center justify-center">
        <div className="absolute left-0 h-2 w-1 scale-0 rounded-r-full bg-white transition-all duration-200 group-hover:scale-100 group-hover:h-5"></div>
        <button className="flex h-12 w-12 items-center justify-center rounded-[24px] bg-[#313338] text-[#23a559] transition-all duration-200 hover:rounded-[16px] hover:bg-[#23a559] hover:text-white shadow-md">
            <Compass size={24} />
        </button>
      </div>
      
      <div className="mt-auto group relative flex items-center justify-center">
        <div className="absolute left-0 h-2 w-1 scale-0 rounded-r-full bg-white transition-all duration-200 group-hover:scale-100 group-hover:h-5"></div>
        <button className="flex h-12 w-12 items-center justify-center rounded-[24px] bg-[#313338] text-[#dbdee1] transition-all duration-200 hover:rounded-[16px] hover:bg-[#5865f2] hover:text-white shadow-md">
            <Settings size={24} />
        </button>
      </div>
    </div>
  );
}
