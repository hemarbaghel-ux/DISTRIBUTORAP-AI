import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { AuditLogRecord } from '../types/ap.ts';

interface AuditTrailViewProps {
  logs: AuditLogRecord[];
}

export function AuditTrailView({ logs }: AuditTrailViewProps) {
  const [search, setSearch] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((log) =>
      [log.action, log.actorEmail, log.entityType, log.entityId, log.reason]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [logs, search]);

  return (
    <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Immutable Financial Audit Trail
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Append-only log of document ingestions, field edits, human verifications, and accounting exports.
          </p>
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <label htmlFor="audit-search-input" className="sr-only">
            Filter audit trail
          </label>
          <input
            id="audit-search-input"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by action, actor, or reason…"
            className="h-9 pl-8 pr-3 w-64 max-w-full text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="py-12 px-6 text-center text-xs text-slate-500">
          No audit records match your current filter.
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {filtered.map((log) => {
            const isExpanded = expandedId === log.id;
            const hasDiff = Boolean(log.beforeJson || log.afterJson);

            return (
              <div key={log.id} className="px-4 py-3 text-xs">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-semibold text-slate-900">
                        {log.action}
                      </span>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span className="text-slate-600">
                        {log.entityType} ({log.entityId})
                      </span>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <span className="text-slate-500">{log.actorEmail}</span>
                    </div>
                    {log.reason && (
                      <p className="text-slate-700">{log.reason}</p>
                    )}
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <time
                      dateTime={log.createdAt}
                      className="font-mono tabular-nums text-[11px] text-slate-500"
                    >
                      {new Date(log.createdAt).toLocaleString()}
                    </time>
                    {hasDiff && (
                      <button
                        type="button"
                        onClick={() => setExpandedId(isExpanded ? null : log.id)}
                        aria-expanded={isExpanded}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline"
                      >
                        {isExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                        Diff
                      </button>
                    )}
                  </div>
                </div>

                {isExpanded && hasDiff && (
                  <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3 bg-slate-50 border border-slate-200 rounded-md p-3 font-mono text-[11px]">
                    <div>
                      <p className="font-sans font-semibold text-slate-600 mb-1">Before</p>
                      <pre className="text-slate-700 overflow-x-auto whitespace-pre-wrap">
                        {log.beforeJson ? JSON.stringify(log.beforeJson, null, 2) : 'null'}
                      </pre>
                    </div>
                    <div>
                      <p className="font-sans font-semibold text-slate-600 mb-1">After</p>
                      <pre className="text-slate-900 overflow-x-auto whitespace-pre-wrap">
                        {log.afterJson ? JSON.stringify(log.afterJson, null, 2) : 'null'}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
