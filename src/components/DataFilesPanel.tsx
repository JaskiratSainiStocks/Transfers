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
  path: string; // POSIX relative path inside data/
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

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function filterTree(node: DataTreeNode, query: string): DataTreeNode | null {
  if (!query) return node;
  const q = query.toLowerCase();
  if (node.type === 'file') {
    return node.path.toLowerCase().includes(q) || node.name.toLowerCase().includes(q) ? node : null;
  }
  const matchedChildren = (node.children || [])
    .map((c) => filterTree(c, query))
    .filter((x): x is DataTreeNode => x !== null);
  if (matchedChildren.length > 0 || node.name.toLowerCase().includes(q)) {
    return {
      ...node,
      children: matchedChildren.length > 0 ? matchedChildren : node.children,
    };
  }
  return null;
}

export const DataFilesPanel: React.FC = () => {
  const [data, setData] = useState<DataFilesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(['Greeks_All', 'DOM', 'GEX', 'Candles', 'Spot_Daily', 'Backtests']),
  );

  const fetchTree = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/data-files');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as DataFilesResponse;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load data files');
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
        `Exported ${json.greeksFiles ?? 0} Greek file(s) & ${json.domFiles ?? 0} DOM file(s)`,
      );
      await fetchTree();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to export Greeks/DOM snapshots');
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

  const filteredRoot = useMemo(() => {
    if (!data?.root) return null;
    return filterTree(data.root, search.trim());
  }, [data, search]);

  const renderNode = (node: DataTreeNode, depth: number): React.ReactNode => {
    const isDir = node.type === 'dir';
    const isOpen = isDir && (search.trim().length > 0 || expanded.has(node.path));
    const padLeft = 12 + depth * 18;

    if (isDir) {
      return (
        <div key={node.path || '__root'}>
          <div
            style={{ paddingLeft: `${padLeft}px` }}
            className="pr-3 py-1.5 flex items-center justify-between gap-2 hover:bg-slate-500/10 border-b border-[var(--dc-border)]/50 transition-colors"
          >
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              className="flex items-center gap-2 min-w-0 flex-1 text-left"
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
              <span className="text-xs font-semibold text-slate-800 dark:text-slate-100 truncate">
                {node.name}
              </span>
              <span className="text-[10.5px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
                {node.fileCount} file{node.fileCount === 1 ? '' : 's'} · {fmtSize(node.sizeBytes)}
              </span>
            </button>
            {node.fileCount > 0 && (
              <a
                href={`/api/data-files/download-zip?path=${encodeURIComponent(node.path)}`}
                download
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-600 dark:text-sky-300 text-[10.5px] font-medium whitespace-nowrap shrink-0 transition-colors"
                title={`Download ${node.name} folder as ZIP`}
              >
                <FolderArchive className="w-3 h-3" />
                <span>ZIP</span>
              </a>
            )}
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
        className="pr-3 py-1.5 flex items-center justify-between gap-2 hover:bg-slate-500/10 border-b border-[var(--dc-border)]/40 transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {isCompressed ? (
            <FileArchive className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          ) : (
            <FileText className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <span className="text-[11.5px] font-mono text-slate-700 dark:text-slate-200 truncate" title={node.path}>
            {node.name}
          </span>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <span className="text-[10.5px] font-mono text-slate-500 dark:text-slate-400">
            {fmtSize(node.sizeBytes)}
          </span>
          <a
            href={`/api/data-files/download?path=${encodeURIComponent(node.path)}`}
            download={node.name}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--dc-border)] dc-subpanel hover:border-sky-500/50 text-slate-700 dark:text-slate-200 text-[10.5px] font-medium transition-colors"
            title={`Download ${node.name}`}
          >
            <Download className="w-3 h-3" />
            <span>Download</span>
          </a>
        </div>
      </div>
    );
  };

  return (
    <section className="dc-panel p-4 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Stored Data Files &amp; Downloads
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Download sorted <span className="font-mono">data/</span> archives: <span className="font-mono">Greeks_All</span> (GEX, DEX, Vanna, Charm, Speed, Gamma, Delta, Vega, Theta, IV), <span className="font-mono">DOM</span> (up to 200L/side), <span className="font-mono">GEX</span>, <span className="font-mono">Candles</span>, <span className="font-mono">Spot_Daily</span>, and <span className="font-mono">Backtests</span>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {exportNote && (
            <span className="text-[11px] font-mono text-emerald-400">{exportNote}</span>
          )}
          {data && (
            <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
              {data.totalFiles.toLocaleString()} files · {fmtSize(data.totalBytes)}
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleExportAll()}
            disabled={exporting}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-xs font-semibold disabled:opacity-50"
          >
            <Download className={`w-3.5 h-3.5 ${exporting ? 'animate-pulse' : ''}`} />
            <span>{exporting ? 'Exporting...' : 'Save Greeks + DEX + DOM'}</span>
          </button>
          <button
            type="button"
            onClick={() => void fetchTree()}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-xs text-slate-700 dark:text-slate-200 hover:text-white disabled:opacity-50"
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

      <OrderflowBackfillCard onImported={() => void fetchTree()} />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter ticker, folder, or date (e.g. QQQ, SPX, 2026)..."
            className="w-full pl-8 pr-3 py-1.5 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={expandAll}
            className="px-2 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
          >
            Expand All
          </button>
          <button
            type="button"
            onClick={collapseAll}
            className="px-2 py-1 rounded border border-[var(--dc-border)] dc-subpanel text-[11px] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
          >
            Collapse
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
          {error}
        </div>
      )}

      <div className="rounded-lg border border-[var(--dc-border)] bg-white/50 dark:bg-[#0b0e14] overflow-hidden max-h-[540px] overflow-y-auto">
        {loading && !data ? (
          <div className="py-10 text-center text-xs text-slate-500">Scanning data folders...</div>
        ) : !filteredRoot || (filteredRoot.children || []).length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500">
            {search.trim() ? 'No files or folders match your filter.' : 'No stored data files found yet.'}
          </div>
        ) : (
          (filteredRoot.children || []).map((child) => renderNode(child, 0))
        )}
      </div>
    </section>
  );
};
