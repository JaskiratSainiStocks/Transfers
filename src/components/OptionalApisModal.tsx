import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  RefreshCw,
  X,
} from 'lucide-react';

interface SourcesStatusPayload {
  alpacaConfigured?: boolean;
  alpacaFeed?: string;
  geminiConfigured?: boolean;
}

interface OptionalApiCardSpec {
  id: 'alpaca' | 'gemini';
  name: string;
  badge: string;
  configured: boolean;
  statusDetail: string;
  benefits: string[];
  withoutIt: string;
  envVars: string[];
  copyText: string;
  portalUrl: string;
  portalLabel: string;
  secondaryUrl?: string;
  secondaryLabel?: string;
}

interface OptionalApisModalProps {
  open: boolean;
  onClose: () => void;
}

export const OptionalApisModal: React.FC<OptionalApisModalProps> = ({ open, onClose }) => {
  const [status, setStatus] = useState<SourcesStatusPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showSecretsGuide, setShowSecretsGuide] = useState(false);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/gex/sources-status');
      if (!res.ok) return;
      const data = (await res.json()) as SourcesStatusPayload;
      setStatus(data);
    } catch {
      // ignore transient network failure
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void fetchStatus();
  }, [open, fetchStatus]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const alpacaOn = Boolean(status?.alpacaConfigured);
  const geminiOn = Boolean(status?.geminiConfigured);

  const cards: OptionalApiCardSpec[] = [
    {
      id: 'alpaca',
      name: 'Alpaca Basic API (Options + IEX Orderflow)',
      badge: 'Free · Non-expiring',
      configured: alpacaOn,
      statusDetail: alpacaOn
        ? `Connected (${status?.alpacaFeed || 'indicative'} options · iex stocks)`
        : 'Not added yet',
      benefits: [
        'Unlocks free historical IEX trades & quotes for QQQ, SPY, and GLD back to 2016 (Lee-Ready footprints)',
        'Unlocks 5-minute intraday option snapshots from Feb 2024 to today (NDX, QQQ, SPX, SPY, GLD)',
        'Caches downloaded days locally so charts & historical replays load instantly',
      ],
      withoutIt:
        'Zero-key sources still run free: Dukascopy tick proxies (NQ 2013+, ES 2012+, GC 2003+), Binance Vision aggTrades (BTC 2017+, GC/PAXG 2020+), and daily options archives.',
      envVars: ['ALPACA_API_KEY', 'ALPACA_API_SECRET', 'ALPACA_OPTIONS_FEED=indicative', 'ALPACA_STOCKS_FEED=iex'],
      copyText: 'ALPACA_API_KEY=\nALPACA_API_SECRET=\nALPACA_OPTIONS_FEED=indicative\nALPACA_STOCKS_FEED=iex',
      portalUrl: 'https://app.alpaca.markets/paper/dashboard/overview',
      portalLabel: 'Open Alpaca API Keys Page',
      secondaryUrl: 'https://alpaca.markets/data',
      secondaryLabel: 'Docs',
    },
    {
      id: 'gemini',
      name: 'Gemini API',
      badge: 'Optional · AI Tools',
      configured: geminiOn,
      statusDetail: geminiOn ? 'Connected' : 'Not added yet',
      benefits: [
        'Enables AI PineScript generation from your chart levels and rules',
        'Enables automated trade review summaries inside the backtester',
      ],
      withoutIt:
        'All charts, Greeks, GEX/DEX levels, footprint orderflow, paper trading, and backtesting work 100% without it.',
      envVars: ['GEMINI_API_KEY'],
      copyText: 'GEMINI_API_KEY=',
      portalUrl: 'https://aistudio.google.com/apikey',
      portalLabel: 'Open Google AI Studio Keys',
    },
  ];

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="optional-apis-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl dc-panel shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[var(--dc-border)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-md bg-sky-500/15 border border-sky-500/35 flex items-center justify-center text-sky-400 shrink-0">
              <KeyRound className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="optional-apis-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100 leading-tight">
                Optional API Upgrades
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Everything core works free with zero keys. Add these only if you want extra features.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void fetchStatus()}
              disabled={loading}
              className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-500 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors disabled:opacity-50"
              title="Refresh API connection status"
              aria-label="Refresh API connection status"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded border border-[var(--dc-border)] dc-subpanel text-slate-500 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors"
              aria-label="Close popup"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3.5 overflow-y-auto">
          {cards.map((api) => (
            <div
              key={api.id}
              className="rounded-lg border border-[var(--dc-border)] dc-subpanel p-4 space-y-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-[13px] font-semibold text-slate-900 dark:text-slate-100">
                      {api.name}
                    </h3>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-[var(--dc-border)] text-slate-600 dark:text-slate-300">
                      {api.badge}
                    </span>
                  </div>
                </div>

                <span
                  className={`inline-flex items-center gap-1 text-[10.5px] font-medium px-2 py-0.5 rounded border ${
                    api.configured
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500 dark:text-emerald-400'
                      : 'border-[var(--dc-border)] text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {api.configured && <CheckCircle2 className="w-3 h-3" />}
                  {api.statusDetail}
                </span>
              </div>

              <ul className="space-y-1 text-xs text-slate-700 dark:text-slate-300 list-disc pl-4">
                {api.benefits.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>

              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                <span className="font-medium text-slate-600 dark:text-slate-300">Without it: </span>
                {api.withoutIt}
              </p>

              {/* Environment variable names (never paste keys in client UI) */}
              <div className="rounded border border-[var(--dc-border)] bg-slate-100/70 dark:bg-[#0b0e14] px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10.5px] text-slate-700 dark:text-slate-300">
                  {api.envVars.map((v) => (
                    <span key={v}>{v}</span>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopy(api.id, api.copyText)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--dc-border)] text-[10px] font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white shrink-0 transition-colors"
                  title="Copy environment variable names"
                >
                  {copiedId === api.id ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-400" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy names</span>
                    </>
                  )}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <a
                  href={api.portalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium transition-colors"
                >
                  <span>{api.portalLabel}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                {api.secondaryUrl && api.secondaryLabel && (
                  <a
                    href={api.secondaryUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[var(--dc-border)] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white text-xs transition-colors"
                  >
                    <span>{api.secondaryLabel}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            </div>
          ))}

          {/* Expandable guide for adding keys to the app server environment (never browser inputs) */}
          <div className="rounded-md border border-[var(--dc-border)] overflow-hidden">
            <button
              type="button"
              onClick={() => setShowSecretsGuide((v) => !v)}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-500/5 transition-colors"
            >
              <span className="text-xs font-medium text-slate-800 dark:text-slate-100">
                Add Keys to This App (Secrets / Environment)
              </span>
              <span className="text-[10.5px] font-medium text-sky-500 dark:text-sky-400">
                {showSecretsGuide ? 'Hide steps' : 'Show where to add'}
              </span>
            </button>
            {showSecretsGuide && (
              <ol className="px-4 pb-3 pt-1 border-t border-[var(--dc-border)] space-y-1.5 text-[11px] text-slate-600 dark:text-slate-300 list-decimal list-inside leading-relaxed">
                <li>Open the provider link above and generate your free API key.</li>
                <li>Click <span className="font-medium text-slate-800 dark:text-slate-100">Copy names</span> on the card above.</li>
                <li>
                  In <span className="font-medium text-slate-800 dark:text-slate-100">AI Studio</span>, open the{' '}
                  <span className="font-medium text-slate-800 dark:text-slate-100">Secrets / Environment Variables</span> panel
                  (or open your local <span className="font-mono">.env</span> file) and paste each variable name with your key.
                </li>
                <li>Restart the app, then click the refresh icon above to confirm it shows <span className="text-emerald-400 font-medium">Connected</span>.</li>
              </ol>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[var(--dc-border)] flex items-center justify-between gap-3">
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            Reopen anytime using the key icon in the top bar.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded border border-[var(--dc-border)] dc-subpanel hover:border-sky-500/50 text-xs font-medium text-slate-800 dark:text-slate-100 transition-colors"
          >
            Continue to App
          </button>
        </div>
      </div>
    </div>
  );
};
