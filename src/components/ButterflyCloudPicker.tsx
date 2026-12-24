import { useState } from 'react';
import {
  BUTTERFLY_CLOUD_OPTIONS,
  getButterflyCloudMeta,
  type ButterflyCloudId,
  type ButterflyCloudPair,
  type ButterflyCloudSlot,
} from '../lib/butterflyCloudPrefs';

function MiniButterflyGlyph({ seed }: { seed: number }) {
  const rows = [
    [18, 42, 14],
    [34, 70, 24],
    [78, 50, 38],
    [56, 88, 46],
    [92, 60, 52],
    [42, 72, 24],
  ];
  const shift = seed % 2 === 0 ? 0 : 1;
  return (
    <div className="w-full flex flex-col gap-[2px]" aria-hidden="true">
      {rows.map((_, i) => {
        const idx = (i + shift) % rows.length;
        const [pw, cw, nw] = rows[idx];
        const netNeg = idx % 3 === 2;
        return (
          <div key={i} className="relative h-[3.5px] w-full flex items-center">
            <div className="absolute top-0 bottom-0 left-1/2 w-px bg-slate-600/50" />
            <div
              className="absolute right-1/2 h-[3px] rounded-l-[1px]"
              style={{ width: `${pw * 0.46}%`, backgroundColor: '#a855f7' }}
            />
            <div
              className="absolute left-1/2 h-[3px] rounded-r-[1px]"
              style={{ width: `${cw * 0.46}%`, backgroundColor: '#fcd34d' }}
            />
            <div
              className={`absolute h-[1.5px] ${netNeg ? 'right-1/2 rounded-l-[1px]' : 'left-1/2 rounded-r-[1px]'}`}
              style={{ width: `${nw * 0.46}%`, backgroundColor: '#e11d48' }}
            />
          </div>
        );
      })}
    </div>
  );
}

interface ButterflyCloudInlineSetupProps {
  onConfirm: (pair: ButterflyCloudPair) => void;
  compact?: boolean;
}

export function ButterflyCloudInlineSetup({ onConfirm, compact = false }: ButterflyCloudInlineSetupProps) {
  const [selected, setSelected] = useState<ButterflyCloudId[]>([]);

  const toggle = (id: ButterflyCloudId) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length < 2) return [...prev, id];
      return [prev[1], id];
    });
  };

  const handleConfirm = () => {
    if (selected.length === 2) onConfirm([selected[0], selected[1]]);
    else if (selected.length === 1) onConfirm([selected[0], 'none']);
    else onConfirm(['none', 'none']);
  };

  return (
    <div
      className={`pointer-events-auto rounded-lg border border-[#263246] bg-[#0b0f17]/94 backdrop-blur-sm text-slate-100 shadow-xl flex flex-col justify-center ${
        compact ? 'p-3 gap-2.5' : 'p-5 gap-3.5 max-w-lg mx-auto'
      }`}
    >
      <div className="text-center">
        <div className={`font-semibold tracking-tight text-slate-100 ${compact ? 'text-[12px]' : 'text-sm'}`}>
          Select Butterfly Clouds
        </div>
        <div className={`text-slate-400 mt-0.5 ${compact ? 'text-[9.5px]' : 'text-[11px]'}`}>
          Pick 1 or 2 clouds, or leave empty. Switch anytime.
        </div>
      </div>

      <div className={`grid gap-1.5 ${compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4'}`}>
        {BUTTERFLY_CLOUD_OPTIONS.map((opt, idx) => {
          const slotIdx = selected.indexOf(opt.id);
          const active = slotIdx !== -1;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => toggle(opt.id)}
              className={`text-left rounded-md border transition-all ${compact ? 'p-2' : 'p-3'} ${
                active
                  ? slotIdx === 0
                    ? 'border-purple-500 bg-purple-500/15'
                    : 'border-amber-400 bg-amber-400/15'
                  : 'border-[#1e2736] bg-[#111722]/90 hover:border-slate-500'
              }`}
            >
              <div className="flex items-center justify-between gap-1 mb-1.5">
                <span className={`font-semibold text-slate-100 ${compact ? 'text-[10.5px]' : 'text-[12px]'}`}>
                  {opt.label}
                </span>
                {active && (
                  <span
                    className={`px-1 rounded text-[9px] font-mono font-bold ${
                      slotIdx === 0 ? 'bg-purple-500/30 text-purple-200' : 'bg-amber-400/30 text-amber-200'
                    }`}
                  >
                    #{slotIdx + 1}
                  </span>
                )}
              </div>
              <MiniButterflyGlyph seed={idx} />
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-1 text-[9.5px] font-mono text-slate-400 truncate">
          {selected.length === 0
            ? 'Empty (0 / 2)'
            : selected.map((id, i) => (
                <span
                  key={id}
                  className={i === 0 ? 'text-purple-300' : 'text-amber-300'}
                >
                  {i > 0 ? ' · ' : ''}
                  {getButterflyCloudMeta(id).shortLabel}
                </span>
              ))}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onConfirm(['none', 'none'])}
            className={`rounded font-mono border border-[#263246] bg-[#111722] hover:border-slate-400 text-slate-300 hover:text-white transition-colors ${
              compact ? 'px-2 py-1 text-[9.5px]' : 'px-2.5 py-1.5 text-[10.5px]'
            }`}
          >
            Empty
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            className={`rounded font-semibold transition-colors bg-rose-600 hover:bg-rose-500 text-white ${
              compact ? 'px-2.5 py-1 text-[10px]' : 'px-3.5 py-1.5 text-[11px]'
            }`}
          >
            {selected.length === 2 ? 'Show 2' : selected.length === 1 ? 'Show 1' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface ButterflyCloudSelectorInlineProps {
  value: ButterflyCloudPair | null;
  onChange: (pair: ButterflyCloudPair) => void;
  compact?: boolean;
}

export function ButterflyCloudSelectorInline({
  value,
  onChange,
  compact = false,
}: ButterflyCloudSelectorInlineProps) {
  const safeValue: ButterflyCloudPair = value || ['15m_gex', '15m_dex'];

  const handlePick = (slot: 0 | 1, nextId: ButterflyCloudSlot) => {
    const other: 0 | 1 = slot === 0 ? 1 : 0;
    if (nextId !== 'none' && safeValue[other] === nextId) {
      const swapped: ButterflyCloudPair = slot === 0 ? [nextId, safeValue[0]] : [safeValue[1], nextId];
      onChange(swapped);
      return;
    }
    const next: ButterflyCloudPair = slot === 0 ? [nextId, safeValue[1]] : [safeValue[0], nextId];
    onChange(next);
  };

  const handleSwap = () => {
    if (safeValue[0] === safeValue[1]) return;
    onChange([safeValue[1], safeValue[0]]);
  };

  if (compact) {
    return (
      <div className="flex items-center gap-1">
        <select
          value={safeValue[0]}
          onChange={(e) => handlePick(0, e.target.value as ButterflyCloudSlot)}
          aria-label="Butterfly Cloud 1"
          className={`px-1.5 py-0.5 rounded border bg-[#0b0f17] text-[10px] font-mono focus:outline-none ${
            safeValue[0] === 'none'
              ? 'border-[#1e2736] text-slate-400 focus:border-slate-500'
              : 'border-purple-500/50 text-purple-200 focus:border-purple-400'
          }`}
        >
          <option value="none">Empty</option>
          {BUTTERFLY_CLOUD_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={handleSwap}
          title="Swap Wing 1 and Wing 2"
          aria-label="Swap butterfly clouds"
          className="px-1 py-0.5 rounded border border-[#1e2736] bg-[#0b0f17] text-[9.5px] text-slate-400 hover:text-slate-100 hover:border-slate-500 transition-colors"
        >
          ⇄
        </button>
        <select
          value={safeValue[1]}
          onChange={(e) => handlePick(1, e.target.value as ButterflyCloudSlot)}
          aria-label="Butterfly Cloud 2"
          className={`px-1.5 py-0.5 rounded border bg-[#0b0f17] text-[10px] font-mono focus:outline-none ${
            safeValue[1] === 'none'
              ? 'border-[#1e2736] text-slate-400 focus:border-slate-500'
              : 'border-amber-400/50 text-amber-200 focus:border-amber-300'
          }`}
        >
          <option value="none">Empty</option>
          {BUTTERFLY_CLOUD_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-[1fr_auto_1fr] gap-1.5 items-end">
        <label className="space-y-0.5">
          <span className="block text-[9.5px] text-purple-300/90 font-mono">Wing 1 (Left)</span>
          <select
            value={safeValue[0]}
            onChange={(e) => handlePick(0, e.target.value as ButterflyCloudSlot)}
            aria-label="Butterfly Wing 1"
            className={`w-full px-2 py-1 rounded border bg-[#0b0e14] text-[10.5px] font-mono focus:outline-none ${
              safeValue[0] === 'none'
                ? 'border-[#1e2736] text-slate-400 focus:border-slate-500'
                : 'border-purple-500/60 text-purple-200 focus:border-purple-400'
            }`}
          >
            <option value="none">Empty</option>
            {BUTTERFLY_CLOUD_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={handleSwap}
          title="Swap Wing 1 and Wing 2"
          aria-label="Swap butterfly wings"
          className="px-2 py-1 rounded border border-[#1e2736] bg-[#111621] text-[10.5px] text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
        >
          ⇄
        </button>
        <label className="space-y-0.5">
          <span className="block text-[9.5px] text-amber-300/90 font-mono">Wing 2 (Right)</span>
          <select
            value={safeValue[1]}
            onChange={(e) => handlePick(1, e.target.value as ButterflyCloudSlot)}
            aria-label="Butterfly Wing 2"
            className={`w-full px-2 py-1 rounded border bg-[#0b0e14] text-[10.5px] font-mono focus:outline-none ${
              safeValue[1] === 'none'
                ? 'border-[#1e2736] text-slate-400 focus:border-slate-500'
                : 'border-amber-400/60 text-amber-200 focus:border-amber-300'
            }`}
          >
            <option value="none">Empty</option>
            {BUTTERFLY_CLOUD_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={() => onChange(['none', 'none'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-slate-100 hover:border-slate-500 transition-colors"
        >
          Set Both Empty
        </button>
        <button
          type="button"
          onClick={() => onChange(['15m_gex', '15m_dex'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-emerald-200 hover:border-emerald-500/60 transition-colors"
        >
          15m Pair
        </button>
        <button
          type="button"
          onClick={() => onChange(['daily_gex', 'daily_dex'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-amber-200 hover:border-amber-500/60 transition-colors"
        >
          Daily Pair
        </button>
      </div>
    </div>
  );
}
