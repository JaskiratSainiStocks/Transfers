import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileArchive,
  FileText,
  Folder,
  FolderArchive,
  FolderOpen,
  RefreshCw,
  Search,
} from 'lucide-react';
import { OrderflowBackfillCard } from './OrderflowBackfillCard';

interface DataTreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  sizeBytes: number;
  fileCount: number;
  modifiedAt: number;
  children?: DataTreeNode[];
}

interface DataFilesResponse {
  totalFiles: number;
  totalBytes: number;
  root: DataTreeNode;
}

const CATEGORY_TABS: Array<{ id: string; label: string; folder?: string }> = [
  { id: 'all', label: 'All Folders' },
  { id: 'Greeks_All', label: 'Greeks & IV', folder: 'Greeks_All' },
  { id: 'GEX', label: 'GEX & DEX', folder: 'GEX' },
  { id: 'Candles', label: 'Candles & Footprint', folder: 'Candles' },
  { id: 'DOM', label: 'DOM', folder: 'DOM' },
  { id: 'Spot_Daily', label: 'Spot & Vol', folder: 'Spot_Daily' },
  { id: 'Backtests', label: 'Backtests', folder: 'Backtests' },
];

const MARKET_CHIPS = ['ALL', 'NQ', 'ES', 'GC', 'BTC'] as const;

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtShortDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toISOString().slice(0, 10);
}

function daysSince(ts: number): number | null {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const todayUtc = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const dUtc = Date.parse(`${new Date(ts).toISOString().slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(dUtc)) return null;
  return Math.max(0, Math.round((todayUtc - dUtc) / 86_400_000));
}

function matchesMarket(nodePath: string, market: string): boolean {
  if (market === 'ALL') return true;
  const upper = nodePath.toUpperCase();
  return (
    upper.includes(`/${market}/`) ||
    upper.endsWith(`/${market}`) ||
    upper.startsWith(`${market}/`) ||
    upper.includes(`_${market}_`) ||
    upper.includes(`/${market}_`) ||
    upper === market
  );
}

function filterTree(node: DataTreeNode, query: string, market: string): DataTreeNode | null {
  const q = query.toLowerCase();
  if (node.type === 'file') {
    const qMatch = !q || node.path.toLowerCase().includes(q) || node.name.toLowerCase().includes(q);
    const mMatch = matchesMarket(node.path, market);
    return qMatch && mMatch ? node : null;
  }
  const matchedChildren = (node.children || [])
    .map((c) => filterTree(c, query, market))
    .filter((x): x is DataTreeNode => x !== null);
  if (matchedChildren.length > 0) {
    return {
      ...node,
      fileCount: matchedChildren.reduce((s, c) => s + (c.type === 'dir' ? c.fileCount : 1), 0),
      sizeBytes: matchedChildren.reduce((s, c) => s + c.sizeBytes, 0),
      children: matchedChildren,
    };
  }
  if (!market || market === 'ALL') {
    if (q && node.name.toLowerCase().includes(q)) return node;
  }
  return null;
}

export const DataFilesPanel: React.FC = () => {
  const [data, setData] = useState<DataFilesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('all');
  const [market, setMarket] = useState<(typeof MARKET_CHIPS)[number]>('ALL');
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(['Greeks_All', 'GEX', 'Candles', 'DOM', 'Spot_Daily']),
  );

  const fetchTree = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/data-files');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData((await res.json()) as DataFilesResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load archive directory.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchTree();
  }, [fetchTree]);

  const handleExportAll = useCallback(async () => {
    setExporting(true);
    setExportNote('');
    setError('');
    try {
      const res = await fetch('/api/data-files/export-now', { method: 'POST' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setExportNote(
        `Saved ${json.greeksFiles ?? 0} Greek file(s) & ${json.domFiles ?? 0} DOM file(s)`,
      );
      await fetchTree();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export snapshots.');
    } finally {
      setExporting(false);
    }
  }, [fetchTree]);

  const toggleDir = (relPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const expandAll = () => {
    if (!data?.root) return;
    const dirs = new Set<string>();
    const walk = (n: DataTreeNode) => {
      if (n.type === 'dir' && n.path) {
        dirs.add(n.path);
        (n.children || []).forEach(walk);
      }
    };
    walk(data.root);
    setExpanded(dirs);
  };

  const collapseAll = () => setExpanded(new Set());

  const newestModifiedTs = useMemo(() => {
    let maxTs = 0;
    const walk = (n: DataTreeNode) => {
      if (n.type === 'file' && n.modifiedAt > maxTs) maxTs = n.modifiedAt;
      (n.children || []).forEach(walk);
    };
    if (data?.root) walk(data.root);
    return maxTs;
  }, [data]);

  const categoryCounts = useMemo(() => {
    const map = new Map<string, { files: number; bytes: number }>();
    for (const ch of data?.root?.children || []) {
      if (ch.type === 'dir') {
        map.set(ch.name, { files: ch.fileCount, bytes: ch.sizeBytes });
      }
    }
    return map;
  }, [data]);

  const visibleChildren = useMemo(() => {
    if (!data?.root) return [] as DataTreeNode[];
    const baseChildren =
      category === 'all'
        ? data.root.children || []
        : (data.root.children || []).filter((c) => c.name === category);
    const out: DataTreeNode[] = [];
    for (const ch of baseChildren) {
      const filtered = filterTree(ch, search.trim(), market);
      if (filtered) out.push(filtered);
    }
    return out;
  }, [data, category, search, market]);

  const lagDays = daysSince(newestModifiedTs);

  const renderNode = (node: DataTreeNode, depth: number): React.ReactNode => {
    const isDir = node.type === 'dir';
    const autoExpand = search.trim().length > 0 || market !== 'ALL' || category !== 'all';
    const isOpen = isDir && (autoExpand || expanded.has(node.path));
    const padLeft = 14 + depth * 18;

    if (isDir) {
      return (
        <div key={node.path || '__root'}>
          <div
            style={{ paddingLeft: `${padLeft}px` }}
            className="pr-3 py-2 grid grid-cols-[1fr_72px_84px_92px_78px] items-center gap-2 hover:bg-slate-500/10 border-b border-[var(--dc-border)]/50 transition-colors"
          >
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              className="flex items-center gap-2 min-w-0 text-left"
            >
              {isOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
              {isOpen ? (
                <FolderOpen className="w-4 h-4 text-amber-400 shrink-0" />
              ) : (
                <Folder className="w-4 h-4 text-amber-400 shrink-0" />
              )}
              <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                {node.name}
              </span>
            </button>

            <span className="text-[11px] font-mono text-right text-slate-500 dark:text-slate-400 tabular-nums">
              {node.fileCount.toLocaleString()}
            </span>
            <span className="text-[11px] font-mono text-right text-slate-700 dark:text-slate-200 tabular-nums">
              {fmtSize(node.sizeBytes)}
            </span>
            <span className="text-[11px] font-mono text-right text-slate-500 dark:text-slate-400 tabular-nums">
              {fmtShortDate(node.modifiedAt)}
            </span>
            <div className="flex justify-end">
              {node.fileCount > 0 && (
                <a
                  href={`/api/data-files/download-zip?path=${encodeURIComponent(node.path)}`}
                  download
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 text-[10.5px] font-semibold transition-colors"
                  title={`Download ${node.name} as ZIP`}
                >
                  <FolderArchive className="w-3 h-3" />
                  <span>ZIP</span>
                </a>
              )}
            </div>
          </div>
          {isOpen && node.children && node.children.map((ch) => renderNode(ch, depth + 1))}
        </div>
      );
    }

    const isCompressed = /\.(gz|zip)$/i.test(node.name);
    return (
      <div
        key={node.path}
        style={{ paddingLeft: `${padLeft + 18}px` }}
        className="pr-3 py-1.5 grid grid-cols-[1fr_72px_84px_92px_78px] items-center gap-2 hover:bg-slate-500/10 border-b border-[var(--dc-border)]/35 transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0">
          {isCompressed ? (
            <FileArchive className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          ) : (
            <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <span
            className="text-[11.5px] font-mono text-slate-700 dark:text-slate-200 truncate"
            title={node.path}
          >
            {node.name}
          </span>
        </div>

        <span className="text-[10.5px] font-mono text-right text-slate-500">—</span>
        <span className="text-[11px] font-mono text-right text-slate-600 dark:text-slate-300 tabular-nums">
          {fmtSize(node.sizeBytes)}
        </span>
        <span className="text-[11px] font-mono text-right text-slate-500 dark:text-slate-400 tabular-nums">
          {fmtShortDate(node.modifiedAt)}
        </span>
        <div className="flex justify-end">
          <a
            href={`/api/data-files/download?path=${encodeURIComponent(node.path)}`}
            download={node.name}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--dc-border)] dc-subpanel hover:border-sky-500/50 text-slate-700 dark:text-slate-200 text-[10.5px] font-medium transition-colors"
            title={`Download ${node.name}`}
          >
            <Download className="w-3 h-3" />
            <span>Get</span>
          </a>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Top Archive Overview Card */}
      <section className="dc-panel p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Files &amp; Archive Downloads
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Export structured market archives sourced from verified public APIs and historical repositories.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {exportNote && (
              <span className="text-[11px] font-mono text-emerald-400">{exportNote}</span>
            )}
            <button
              type="button"
              onClick={() => void handleExportAll()}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 text-xs font-semibold disabled:opacity-50"
            >
              <Download className={`w-3.5 h-3.5 ${exporting ? 'animate-pulse' : ''}`} />
              <span>{exporting ? 'Exporting...' : 'Export Greeks & DOM'}</span>
            </button>
            <button
              type="button"
              onClick={() => void fetchTree()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-700 dark:text-slate-200 hover:text-white disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <a
              href="/api/data-files/download-zip?path="
              download="market_data_archive.zip"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors"
            >
              <FolderArchive className="w-3.5 h-3.5" />
              <span>Download All (.zip)</span>
            </a>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 text-xs">
          <div className="p-3 rounded-lg border border-[var(--dc-border)] dc-subpanel">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Archived Files</div>
            <div className="font-mono text-base font-semibold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
              {data ? data.totalFiles.toLocaleString() : '—'}
            </div>
          </div>
          <div className="p-3 rounded-lg border border-[var(--dc-border)] dc-subpanel">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Total Size</div>
            <div className="font-mono text-base font-semibold text-sky-400 tabular-nums mt-0.5">
              {data ? fmtSize(data.totalBytes) : '—'}
            </div>
          </div>
          <div className="p-3 rounded-lg border border-[var(--dc-border)] dc-subpanel">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Latest Archive File</div>
            <div className="font-mono text-base font-semibold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
              {newestModifiedTs > 0 ? fmtShortDate(newestModifiedTs) : '—'}
            </div>
          </div>
          <div className="p-3 rounded-lg border border-[var(--dc-border)] dc-subpanel">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">Freshness Status</div>
            <div
              className={`font-mono text-base font-semibold tabular-nums mt-0.5 ${
                lagDays !== null && lagDays <= 7 ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {lagDays === null ? '—' : lagDays === 0 ? 'Current (0d)' : `${lagDays}d lag (≤7d)`}
            </div>
          </div>
        </div>
      </section>

      {/* Free Historical Backfill & Expansion Console */}
      <OrderflowBackfillCard onImported={() => void fetchTree()} />

      {/* Clean Categorized File Browser */}
      <section className="dc-panel overflow-hidden">
        <div className="px-4 py-3 border-b border-[var(--dc-border)] space-y-3">
          {/* Category Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {CATEGORY_TABS.map((tab) => {
                const stat = tab.folder ? categoryCounts.get(tab.folder) : null;
                const active = category === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setCategory(tab.id)}
                    className={`px-2.5 py-1.5 rounded text-xs font-medium transition-colors ${
                      active
                        ? 'bg-sky-600 text-white'
                        : 'border border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    {tab.label}
                    {stat && (
                      <span className={`ml-1.5 font-mono text-[10px] ${active ? 'text-sky-100' : 'text-slate-400'}`}>
                        {stat.files}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1">
              {MARKET_CHIPS.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMarket(m)}
                  className={`px-2 py-1 rounded text-[11px] font-mono transition-colors ${
                    market === m
                      ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold'
                      : 'border border-[var(--dc-border)] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>

          {/* Search & Tree Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search file, ticker, or date (e.g. gvz, dvol, QQQ, 2026)..."
                className="w-full pl-8 pr-3 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={expandAll}
                className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
              >
                Expand All
              </button>
              <button
                type="button"
                onClick={collapseAll}
                className="px-2.5 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
              >
                Collapse
              </button>
            </div>
          </div>
        </div>

        {error && (
          <div className="mx-4 mt-3 rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
            {error}
          </div>
        )}

        {/* Table Column Headers */}
        <div className="px-3.5 py-2 bg-slate-100/80 dark:bg-[#151b26] border-b border-[var(--dc-border)] grid grid-cols-[1fr_72px_84px_92px_78px] gap-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          <span>Path / File</span>
          <span className="text-right">Files</span>
          <span className="text-right">Size</span>
          <span className="text-right">Modified</span>
          <span className="text-right">Export</span>
        </div>

        {/* Scrollable Directory Tree */}
        <div className="bg-white/50 dark:bg-[#0b0e14] max-h-[520px] overflow-y-auto">
          {loading && !data ? (
            <div className="py-12 text-center text-xs text-slate-500">Scanning archive folders...</div>
          ) : visibleChildren.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              {search.trim() || market !== 'ALL' || category !== 'all'
                ? 'No files match the current filters.'
                : 'No archive files available yet.'}
            </div>
          ) : (
            visibleChildren.map((child) => renderNode(child, 0))
          )}
        </div>
      </section>
    </div>
  );
};
