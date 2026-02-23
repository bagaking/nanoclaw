import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiLiveContainerLog,
  ApiLogsLatestResponse,
  ApiLogsListResponse,
  ApiLogsTailResponse,
} from '../types';
import { Activity, ChevronDown, ChevronUp, FileText, RefreshCw, SquareTerminal } from 'lucide-react';

interface LogViewProps {
  selectedJid: string | null;
}

type ParsedLineKind =
  | 'message'
  | 'result'
  | 'lifecycle'
  | 'warning'
  | 'error'
  | 'token'
  | 'raw';

interface ParsedLine {
  id: number;
  kind: ParsedLineKind;
  timestamp?: string;
  stream?: 'stdout' | 'stderr';
  msgNo?: number;
  isMsgDetail?: boolean;
  title: string;
  detail?: string;
  raw: string;
}

function parseLine(rawLine: string, id: number): ParsedLine {
  let line = rawLine;
  let timestamp: string | undefined;
  let stream: 'stdout' | 'stderr' | undefined;

  const prefixMatch = line.match(/^\[([^\]]+)\] \[(stdout|stderr)\] (.*)$/);
  if (prefixMatch) {
    timestamp = prefixMatch[1];
    stream = prefixMatch[2] as 'stdout' | 'stderr';
    line = prefixMatch[3];
  }

  const body = line.startsWith('[agent-runner] ')
    ? line.slice('[agent-runner] '.length)
    : line;

  const msgDetailMatch = body.match(/^\[msg #(\d+) detail\]\s*(.*)$/);
  if (msgDetailMatch) {
    const [, n, detailText] = msgDetailMatch;
    return {
      id,
      kind: 'raw',
      timestamp,
      stream,
      msgNo: Number(n),
      isMsgDetail: true,
      title: detailText.trim(),
      raw: rawLine,
    };
  }

  const msgMatch = body.match(/^\[msg #(\d+)\] type=([^\s]+)\s*(.*)$/);
  if (msgMatch) {
    const [, n, type, rest] = msgMatch;
    return {
      id,
      kind: rest.includes('usage(') ? 'token' : 'message',
      timestamp,
      stream,
      msgNo: Number(n),
      title: `#${n} ${type}`,
      detail: rest.trim() || undefined,
      raw: rawLine,
    };
  }

  if (body.startsWith('Result #')) {
    return {
      id,
      kind: body.includes('usage(') ? 'token' : 'result',
      timestamp,
      stream,
      title: body,
      raw: rawLine,
    };
  }

  if (
    body.includes('Starting query') ||
    body.includes('Query ended') ||
    body.includes('Close sentinel') ||
    body.includes('Session initialized') ||
    body.includes('Piping IPC message') ||
    body.includes('Query done')
  ) {
    return { id, kind: 'lifecycle', timestamp, stream, title: body, raw: rawLine };
  }

  if (body.includes('usage(') || body.includes('Token usage')) {
    return { id, kind: 'token', timestamp, stream, title: body, raw: rawLine };
  }

  if (/error|failed|timeout/i.test(body)) {
    return { id, kind: 'error', timestamp, stream, title: body, raw: rawLine };
  }

  if (/warn/i.test(body)) {
    return { id, kind: 'warning', timestamp, stream, title: body, raw: rawLine };
  }

  return { id, kind: 'raw', timestamp, stream, title: body, raw: rawLine };
}

function kindClasses(kind: ParsedLineKind): string {
  switch (kind) {
    case 'message':
      return 'border-indigo-500/30 bg-indigo-500/[0.06]';
    case 'result':
      return 'border-emerald-500/30 bg-emerald-500/[0.08]';
    case 'lifecycle':
      return 'border-sky-500/30 bg-sky-500/[0.08]';
    case 'token':
      return 'border-violet-500/30 bg-violet-500/[0.08]';
    case 'warning':
      return 'border-amber-500/30 bg-amber-500/[0.08]';
    case 'error':
      return 'border-red-500/40 bg-red-500/[0.10]';
    default:
      return 'border-[#3f4147] bg-[#2b2d31]';
  }
}

export function LogView({ selectedJid }: LogViewProps) {
  const [files, setFiles] = useState<ApiLogsListResponse['files']>([]);
  const [selectedFile, setSelectedFile] = useState<string>('');
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>('');
  const [viewMode, setViewMode] = useState<'timeline' | 'raw'>('timeline');
  const [source, setSource] = useState<'live' | 'file' | null>(null);
  const [liveMeta, setLiveMeta] = useState<ApiLiveContainerLog | null>(null);
  const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({});
  const timelineRef = useRef<HTMLDivElement>(null);

  const isLatestMode = selectedFile === '';

  useEffect(() => {
    if (!selectedJid) {
      setFiles([]);
      setSelectedFile('');
      setContent('');
      setSource(null);
      setLiveMeta(null);
      setExpandedRows({});
      return;
    }

    fetchLogList();
    const interval = setInterval(fetchLogList, 3000);
    return () => clearInterval(interval);
  }, [selectedJid]);

  useEffect(() => {
    setExpandedRows({});
  }, [selectedJid, selectedFile]);

  useEffect(() => {
    if (!selectedJid) return;
    fetchLogContent();
    const interval = setInterval(fetchLogContent, isLatestMode ? 1000 : 2000);
    return () => clearInterval(interval);
  }, [selectedFile, selectedJid, isLatestMode]);

  useEffect(() => {
    if (!timelineRef.current) return;
    timelineRef.current.scrollTop = timelineRef.current.scrollHeight;
  }, [content]);

  const parsedLines = useMemo(() => {
    const parsed = (content || '')
      .split('\n')
      .map((line, idx) => ({ line, idx }))
      .filter(({ line }) => line.trim().length > 0)
      .map(({ line, idx }) => parseLine(line, idx));

    const merged: ParsedLine[] = [];
    const msgLineIndex = new Map<number, number>();

    for (const line of parsed) {
      if (line.isMsgDetail && line.msgNo && msgLineIndex.has(line.msgNo)) {
        const targetIdx = msgLineIndex.get(line.msgNo)!;
        const existing = merged[targetIdx];
        if (existing) {
          const nextDetail = line.title.trim();
          if (nextDetail) {
            existing.detail = existing.detail
              ? `${existing.detail}\n${nextDetail}`
              : nextDetail;
          }
        }
        continue;
      }

      const idx = merged.length;
      merged.push(line);
      if (line.msgNo) {
        msgLineIndex.set(line.msgNo, idx);
      }
    }

    return merged;
  }, [content]);

  const toggleRow = (id: number) => {
    setExpandedRows((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const fetchLogList = async () => {
    try {
      const res = await fetch(`/api/logs/list?jid=${encodeURIComponent(selectedJid || '')}`);
      if (!res.ok) throw new Error('Failed to fetch logs list');
      const data: ApiLogsListResponse = await res.json();
      const nextFiles = data.files || [];
      setFiles(nextFiles);
      setError('');
      setSelectedFile((prev) => {
        if (!prev) return '';
        return nextFiles.some((f) => f.file === prev) ? prev : '';
      });
    } catch {
      setError('Failed to fetch logs list.');
    }
  };

  const fetchLogContent = async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({
        jid: selectedJid || '',
        bytes: '200000',
      });

      if (isLatestMode) {
        const res = await fetch(`/api/logs/latest?${params.toString()}`);
        if (res.status === 404) {
          setContent('(No logs yet)');
          setSource(null);
          setLiveMeta(null);
          setError('');
          return;
        }
        if (!res.ok) throw new Error('Failed to fetch latest log content');
        const data: ApiLogsLatestResponse = await res.json();
        setContent(data.content || '(empty)');
        setSource(data.source || null);
        setLiveMeta(data.live || null);
      } else {
        params.set('file', selectedFile);
        const res = await fetch(`/api/logs/tail?${params.toString()}`);
        if (res.status === 404) {
          setContent('(No logs yet)');
          setSource(null);
          setLiveMeta(null);
          setError('');
          return;
        }
        if (!res.ok) throw new Error('Failed to fetch log content');
        const data: ApiLogsTailResponse = await res.json();
        setContent(data.content || '(empty)');
        setSource('file');
        setLiveMeta(null);
      }

      setError('');
    } catch {
      setError('Error loading logs.');
      setContent('');
      setSource(null);
      setLiveMeta(null);
    } finally {
      setLoading(false);
    }
  };

  if (!selectedJid) {
    return (
      <div className="flex h-full items-center justify-center text-[#949ba4]">
        Select a conversation to view agent logs.
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#313338]">
      <div className="h-12 border-b border-[#26272d] flex items-center px-4 gap-3 bg-[#313338] shadow-sm">
        <div className="flex items-center gap-2 text-[#dbdee1] font-semibold">
          <SquareTerminal size={18} />
          <span>Agent Logs</span>
        </div>

        <select
          value={selectedFile}
          onChange={(e) => setSelectedFile(e.target.value)}
          className="bg-[#1e1f22] text-[#dbdee1] text-xs rounded px-2 py-1 outline-none border border-[#26272d] hover:border-[#404249] transition-colors"
        >
          <option value="">Latest Run</option>
          {files.map((f) => (
            <option key={f.file} value={f.file}>
              {f.file} ({new Date(f.mtimeMs).toLocaleString()})
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1 bg-[#1e1f22] rounded p-0.5">
          <button
            onClick={() => setViewMode('timeline')}
            className={`px-2 py-1 rounded text-[11px] font-medium transition-colors ${viewMode === 'timeline' ? 'bg-[#404249] text-white' : 'text-[#949ba4] hover:text-[#dbdee1]'}`}
          >
            Timeline
          </button>
          <button
            onClick={() => setViewMode('raw')}
            className={`px-2 py-1 rounded text-[11px] font-medium transition-colors ${viewMode === 'raw' ? 'bg-[#404249] text-white' : 'text-[#949ba4] hover:text-[#dbdee1]'}`}
          >
            Raw
          </button>
        </div>

        <div className="ml-auto flex items-center gap-2 text-[11px]">
          {isLatestMode && source === 'live' && (
            <span className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-2 py-1 text-emerald-300 border border-emerald-500/30">
              <Activity size={12} />
              Live
            </span>
          )}
          {isLatestMode && source === 'file' && (
            <span className="inline-flex items-center gap-1 rounded bg-slate-500/20 px-2 py-1 text-slate-300 border border-slate-500/30">
              <FileText size={12} />
              Latest file
            </span>
          )}
          <button
            onClick={fetchLogContent}
            className="p-1.5 hover:bg-[#3f4147] rounded text-[#b5bac1] hover:text-[#dbdee1] transition-colors"
            title="Refresh Logs"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {isLatestMode && liveMeta && (
        <div className="border-b border-[#26272d] bg-[#2b2d31] px-4 py-2 text-[11px] text-[#b5bac1] flex items-center gap-3">
          <span>container: {liveMeta.containerName}</span>
          <span>started: {new Date(liveMeta.startedAt).toLocaleTimeString()}</span>
          <span>updated: {new Date(liveMeta.updatedAt).toLocaleTimeString()}</span>
          {!liveMeta.active && liveMeta.exitCode !== undefined && (
            <span>exit: {String(liveMeta.exitCode)}</span>
          )}
          {liveMeta.truncated && <span className="text-amber-300">tail-only</span>}
        </div>
      )}

      <div className="flex-1 overflow-hidden bg-[#2b2d31] p-4">
        {error && (
          <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            {error}
          </div>
        )}

        {viewMode === 'timeline' ? (
          <div ref={timelineRef} className="h-full overflow-auto custom-scrollbar space-y-2 pr-1">
            {parsedLines.length === 0 ? (
              <div className="text-xs text-[#949ba4]">(No logs yet)</div>
            ) : (
              parsedLines.map((line) => (
                <div
                  key={line.id}
                  className={`rounded border px-3 py-2 text-xs ${kindClasses(line.kind)} ${
                    line.detail ? 'cursor-pointer' : ''
                  }`}
                  onClick={line.detail ? () => toggleRow(line.id) : undefined}
                >
                  <div className="flex items-center gap-2">
                    {line.timestamp && (
                      <span className="text-[10px] text-[#949ba4]">{line.timestamp}</span>
                    )}
                    {line.stream && (
                      <span className="text-[10px] uppercase tracking-wide text-[#b5bac1]">
                        {line.stream}
                      </span>
                    )}
                    {line.detail && (
                      <span className="text-[#b5bac1]">
                        {expandedRows[line.id] ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </span>
                    )}
                    <span className="font-semibold text-[#dbdee1]">{line.title}</span>
                  </div>
                  {line.detail && (
                    expandedRows[line.id] ? (
                      <div className="mt-1 space-y-2">
                        <div className="font-mono text-[11px] text-[#c8ccd1] whitespace-pre-wrap break-all">
                          {line.detail}
                        </div>
                        <div className="font-mono text-[10px] text-[#949ba4] whitespace-pre-wrap break-all border-t border-[#3f4147] pt-1">
                          raw: {line.raw}
                        </div>
                      </div>
                    ) : (
                      <div className="mt-1 font-mono text-[11px] text-[#b9bec4] whitespace-pre-wrap break-all max-h-5 overflow-hidden">
                        {line.detail.split('\n')[0]}
                      </div>
                    )
                  )}
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="h-full overflow-auto custom-scrollbar">
            <pre className="font-mono text-xs text-[#dbdee1] whitespace-pre-wrap break-all leading-5">
              {content || '(No logs yet)'}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
