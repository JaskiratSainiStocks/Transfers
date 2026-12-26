import { Fragment, useState } from 'react';
import {
  BUTTERFLY_CLOUD_OPTIONS,
  getButterflyCloudMeta,
  type ButterflyCloudId,
  type ButterflyCloudPair,
  type ButterflyCloudSlot,
} from '../lib/butterflyCloudPrefs';

function MiniButterflyGlyph({ seed, isVp = false }: { seed: number; isVp?: boolean }) {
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
        if (isVp) {
          return (
            <div key={i} className="relative h-[3.5px] w-full flex items-center">
              <div className="absolute top-0 bottom-0 left-1/2 w-px bg-slate-500/50" />
              <div
                className="absolute right-1/2 h-[3px] rounded-l-[1px]"
                style={{ width: `${nw * 0.65}%`, backgroundColor: netNeg ? '#ef4444' : '#22c55e' }}
              />
              <div
                className="absolute left-1/2 h-[3px] rounded-r-[1px]"
                style={{ width: `${cw * 0.46}%`, backgroundColor: '#fbbf24' }}
              />
            </div>
          );
        }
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
      if (prev.length < 3) return [...prev, id];
      return [prev[1], prev[2], id];
    });
  };

  const handleConfirm = () => {
    onConfirm([selected[0] ?? 'none', selected[1] ?? 'none', selected[2] ?? 'none']);
  };

  return (
    <div
      className={`pointer-events-auto rounded-lg border border-[#263246] bg-[#0b0f17]/94 backdrop-blur-sm text-slate-100 shadow-xl flex flex-col justify-center ${
        compact ? 'p-3 gap-2.5' : 'p-5 gap-3.5 max-w-2xl mx-auto'
      }`}
    >
      <div className="text-center">
        <div className={`font-semibold tracking-tight text-slate-100 ${compact ? 'text-[12px]' : 'text-sm'}`}>
          Select Butterfly Clouds
        </div>
        <div className={`text-slate-400 mt-0.5 ${compact ? 'text-[9.5px]' : 'text-[11px]'}`}>
          Pick up to 3 clouds, or leave empty. Switch anytime.
        </div>
      </div>

      <div className={`grid gap-1.5 ${compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-5'}`}>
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
                    : slotIdx === 1
                      ? 'border-amber-400 bg-amber-400/15'
                      : 'border-sky-400 bg-sky-400/15'
                  : 'border-[#1e2736] bg-[#111722]/90 hover:border-slate-500'
              }`}
            >
              <div className="flex items-center justify-between gap-1 mb-1.5">
                <span className={`font-semibold text-slate-100 ${compact ? 'text-[10px]' : 'text-[11.5px]'}`}>
                  {opt.label}
                </span>
                {active && (
                  <span
                    className={`px-1 rounded text-[9px] font-mono font-bold ${
                      slotIdx === 0
                        ? 'bg-purple-500/30 text-purple-200'
                        : slotIdx === 1
                          ? 'bg-amber-400/30 text-amber-200'
                          : 'bg-sky-400/30 text-sky-200'
                    }`}
                  >
                    #{slotIdx + 1}
                  </span>
                )}
              </div>
              <MiniButterflyGlyph seed={idx} isVp={opt.id === 'volume_delta'} />
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-1 text-[9.5px] font-mono text-slate-400 truncate">
          {selected.length === 0
            ? 'Empty (0 / 3)'
            : selected.map((id, i) => (
                <span
                  key={id}
                  className={i === 0 ? 'text-purple-300' : i === 1 ? 'text-amber-300' : 'text-sky-300'}
                >
                  {i > 0 ? ' · ' : ''}
                  {getButterflyCloudMeta(id).shortLabel}
                </span>
              ))}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onConfirm(['none', 'none', 'none'])}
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
            {selected.length > 0 ? `Show ${selected.length}` : 'Apply'}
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

function slotSelectTone(slotIdx: 0 | 1 | 2, val: ButterflyCloudSlot, fullBorder: boolean): string {
  if (val === 'none') return 'border-[#1e2736] text-slate-400 focus:border-slate-500';
  if (val === 'volume_delta') {
    return fullBorder
      ? 'border-yellow-400/65 text-yellow-200 focus:border-yellow-300'
      : 'border-yellow-400/50 text-yellow-200 focus:border-yellow-300';
  }
  if (slotIdx === 0) {
    return fullBorder
      ? 'border-purple-500/60 text-purple-200 focus:border-purple-400'
      : 'border-purple-500/50 text-purple-200 focus:border-purple-400';
  }
  if (slotIdx === 1) {
    return fullBorder
      ? 'border-amber-400/60 text-amber-200 focus:border-amber-300'
      : 'border-amber-400/50 text-amber-200 focus:border-amber-300';
  }
  return fullBorder
    ? 'border-sky-400/60 text-sky-200 focus:border-sky-300'
    : 'border-sky-400/50 text-sky-200 focus:border-sky-300';
}

export function ButterflyCloudSelectorInline({
  value,
  onChange,
  compact = false,
}: ButterflyCloudSelectorInlineProps) {
  const safeValue: ButterflyCloudPair = value || ['15m_gex', '15m_dex', 'volume_delta'];

  const handlePick = (slot: 0 | 1 | 2, nextId: ButterflyCloudSlot) => {
    const next: ButterflyCloudPair = [safeValue[0], safeValue[1], safeValue[2]];
    // Allow 'none' and 'volume_delta' in multiple slots freely; swap duplicate Greek feeds
    if (nextId !== 'none' && nextId !== 'volume_delta') {
      const otherIdx = ([0, 1, 2] as const).find((i) => i !== slot && safeValue[i] === nextId);
      if (otherIdx !== undefined) {
        next[otherIdx] = safeValue[slot];
      }
    }
    next[slot] = nextId;
    onChange(next);
  };

  const handleSwap = (a: 0 | 1 | 2, b: 0 | 1 | 2) => {
    if (safeValue[a] === safeValue[b]) return;
    const next: ButterflyCloudPair = [safeValue[0], safeValue[1], safeValue[2]];
    const tmp = next[a];
    next[a] = next[b];
    next[b] = tmp;
    onChange(next);
  };

  if (compact) {
    return (
      <div className="flex items-center gap-1">
        <select
          value={safeValue[0]}
          onChange={(e) => handlePick(0, e.target.value as ButterflyCloudSlot)}
          aria-label="Butterfly Cloud 1"
          className={`px-1 py-0.5 rounded border bg-[#0b0f17] text-[10px] font-mono focus:outline-none max-w-[92px] ${slotSelectTone(0, safeValue[0], false)}`}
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
          onClick={() => handleSwap(0, 1)}
          title="Swap Wing 1 and Wing 2"
          aria-label="Swap butterfly clouds 1 and 2"
          className="px-0.5 py-0.5 rounded border border-[#1e2736] bg-[#0b0f17] text-[9px] text-slate-400 hover:text-slate-100 hover:border-slate-500 transition-colors"
        >
          ⇄
        </button>
        <select
          value={safeValue[1]}
          onChange={(e) => handlePick(1, e.target.value as ButterflyCloudSlot)}
          aria-label="Butterfly Cloud 2"
          className={`px-1 py-0.5 rounded border bg-[#0b0f17] text-[10px] font-mono focus:outline-none max-w-[92px] ${slotSelectTone(1, safeValue[1], false)}`}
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
          onClick={() => handleSwap(1, 2)}
          title="Swap Wing 2 and Wing 3"
          aria-label="Swap butterfly clouds 2 and 3"
          className="px-0.5 py-0.5 rounded border border-[#1e2736] bg-[#0b0f17] text-[9px] text-slate-400 hover:text-slate-100 hover:border-slate-500 transition-colors"
        >
          ⇄
        </button>
        <select
          value={safeValue[2]}
          onChange={(e) => handlePick(2, e.target.value as ButterflyCloudSlot)}
          aria-label="Butterfly Cloud 3"
          className={`px-1 py-0.5 rounded border bg-[#0b0f17] text-[10px] font-mono focus:outline-none max-w-[98px] ${slotSelectTone(2, safeValue[2], false)}`}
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
      <div className="grid grid-cols-[1fr_auto_1fr_auto_1fr] gap-1 items-end">
        {([0, 1, 2] as const).map((slotIdx, idx) => (
          <Fragment key={slotIdx}>
            {idx > 0 && (
              <button
                type="button"
                onClick={() => handleSwap((slotIdx - 1) as 0 | 1, slotIdx)}
                title={`Swap Wing ${slotIdx} and Wing ${slotIdx + 1}`}
                aria-label={`Swap butterfly wings ${slotIdx} and ${slotIdx + 1}`}
                className="px-1.5 py-1 rounded border border-[#1e2736] bg-[#111621] text-[10px] text-slate-300 hover:text-white hover:border-slate-500 transition-colors"
              >
                ⇄
              </button>
            )}
            <label className="space-y-0.5 min-w-0">
              <span
                className={`block text-[9px] font-mono truncate ${
                  slotIdx === 0
                    ? 'text-purple-300/90'
                    : slotIdx === 1
                      ? 'text-amber-300/90'
                      : 'text-sky-300/90'
                }`}
              >
                Wing {slotIdx + 1}
              </span>
              <select
                value={safeValue[slotIdx]}
                onChange={(e) => handlePick(slotIdx, e.target.value as ButterflyCloudSlot)}
                aria-label={`Butterfly Wing ${slotIdx + 1}`}
                className={`w-full px-1.5 py-1 rounded border bg-[#0b0e14] text-[10px] font-mono focus:outline-none ${slotSelectTone(slotIdx, safeValue[slotIdx], true)}`}
              >
                <option value="none">Empty</option>
                {BUTTERFLY_CLOUD_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </Fragment>
        ))}
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={() => onChange(['none', 'none', 'none'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-slate-100 hover:border-slate-500 transition-colors"
        >
          Set All Empty
        </button>
        <button
          type="button"
          onClick={() => onChange(['15m_gex', '15m_dex', 'volume_delta'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-emerald-200 hover:border-emerald-500/60 transition-colors"
        >
          15m + VP/Δ
        </button>
        <button
          type="button"
          onClick={() => onChange(['daily_gex', 'daily_dex', 'volume_delta'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-amber-200 hover:border-amber-500/60 transition-colors"
        >
          Daily + VP/Δ
        </button>
        <button
          type="button"
          onClick={() => onChange(['15m_gex', '15m_dex', 'daily_gex'])}
          className="px-1.5 py-0.5 rounded border border-[#1e2736] bg-[#111621] text-[9.5px] font-mono text-slate-400 hover:text-sky-200 hover:border-sky-500/60 transition-colors"
        >
          3 Greeks
        </button>
      </div>
    </div>
  );
}
