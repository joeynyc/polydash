import React, { useId, useMemo, useRef, useState } from 'react';
import { DASH, fmtClockTime, isNum } from '@/lib/format';

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  unit?: string;
  values: Array<number | null | undefined>;
  format?: (v: number) => string;
  fillArea?: boolean;
}

export interface InteractiveAreaChartProps {
  timestamps: number[];
  series: ChartSeries[];
  height?: number;
  min?: number;
  max?: number;
  yAxisFormat?: (v: number) => string;
  emptyLabel?: string;
  ariaLabel?: string;
  minGapMs?: number;
}

function findNearestTimestampIndex(timestamps: number[], targetTs: number): number {
  const n = timestamps.length;
  if (n <= 1) return 0;
  if (targetTs <= timestamps[0]) return 0;
  if (targetTs >= timestamps[n - 1]) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midTs = timestamps[mid];
    if (midTs === targetTs) return mid;
    if (midTs < targetTs) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  // hi < targetTs < lo
  if (hi < 0) return 0;
  if (lo >= n) return n - 1;
  return targetTs - timestamps[hi] <= timestamps[lo] - targetTs ? hi : lo;
}

function computeGapThresholdMs(timestamps: number[], minGapMs = 30_000): number {
  const deltas: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const dt = timestamps[i] - timestamps[i - 1];
    if (Number.isFinite(dt) && dt > 0) {
      deltas.push(dt);
    }
  }
  if (deltas.length === 0) return minGapMs;
  deltas.sort((a, b) => a - b);
  const medianStep = deltas[Math.floor(deltas.length / 2)];
  return Math.max(minGapMs, medianStep * 4);
}

export function InteractiveAreaChart({
  timestamps,
  series,
  height = 196,
  min: fixedMin,
  max: fixedMax,
  yAxisFormat,
  emptyLabel = 'Collecting telemetry samples…',
  ariaLabel = 'Telemetry history chart',
  minGapMs = 30_000,
}: InteractiveAreaChartProps) {
  const uid = useId().replace(/:/g, '');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const viewW = 720;
  const viewH = height;
  const padL = 44;
  const padR = 12;
  const padT = 10;
  const padB = 22;
  const innerW = viewW - padL - padR;
  const innerH = viewH - padT - padB;

  const computed = useMemo(() => {
    const n = timestamps.length;
    if (n === 0 || series.length === 0) return null;

    let minVal = fixedMin ?? Infinity;
    let maxVal = fixedMax ?? -Infinity;

    for (const s of series) {
      for (const v of s.values) {
        if (isNum(v)) {
          if (fixedMin === undefined && v < minVal) minVal = v;
          if (fixedMax === undefined && v > maxVal) maxVal = v;
        }
      }
    }

    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return null;

    if (fixedMin === undefined && minVal > 0 && minVal < maxVal * 0.25) {
      minVal = 0;
    }

    if (maxVal - minVal < 1e-6) {
      if (maxVal === 0) {
        maxVal = 10;
      } else {
        minVal = Math.max(0, minVal * 0.85);
        maxVal = maxVal * 1.15;
      }
    } else if (fixedMax === undefined) {
      maxVal = maxVal + (maxVal - minVal) * 0.08;
    }

    let minTs = timestamps[0];
    let maxTs = timestamps[n - 1];
    for (let i = 0; i < n; i++) {
      const ts = timestamps[i];
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    }
    const tsSpan = maxTs - minTs;
    const gapThresholdMs = computeGapThresholdMs(timestamps, minGapMs);

    const toXByTs = (ts: number) =>
      n <= 1 || tsSpan <= 0
        ? padL + innerW
        : padL + ((ts - minTs) / tsSpan) * innerW;

    const toX = (i: number) => toXByTs(timestamps[i]);

    const toY = (v: number) => {
      const clamped = Math.max(minVal, Math.min(maxVal, v));
      const ratio = (clamped - minVal) / (maxVal - minVal);
      return padT + innerH - ratio * innerH;
    };

    const seriesGeoms = series.map((s) => {
      const segments: Array<Array<{ x: number; y: number }>> = [];
      let cur: Array<{ x: number; y: number }> = [];
      let sMin = Infinity;
      let sMax = -Infinity;
      let sSum = 0;
      let sCount = 0;
      let sLast: number | null = null;

      for (let i = 0; i < n; i++) {
        // Break paths cleanly across large time gaps or non-monotonic jumps
        if (i > 0 && cur.length > 0) {
          const dt = timestamps[i] - timestamps[i - 1];
          if (dt > gapThresholdMs || dt < 0) {
            segments.push(cur);
            cur = [];
          }
        }

        const v = s.values[i];
        if (isNum(v)) {
          cur.push({ x: toX(i), y: toY(v) });
          if (v < sMin) sMin = v;
          if (v > sMax) sMax = v;
          sSum += v;
          sCount += 1;
          sLast = v;
        } else if (cur.length > 0) {
          segments.push(cur);
          cur = [];
        }
      }
      if (cur.length > 0) segments.push(cur);

      const linePaths: string[] = [];
      const areaPaths: string[] = [];
      const baseY = padT + innerH;

      for (const seg of segments) {
        if (seg.length === 1) {
          const p = seg[0];
          linePaths.push(`M ${p.x.toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 0.5).toFixed(1)} ${p.y.toFixed(1)}`);
          continue;
        }
        let d = `M ${seg[0].x.toFixed(1)} ${seg[0].y.toFixed(1)}`;
        for (let i = 1; i < seg.length; i++) {
          d += ` L ${seg[i].x.toFixed(1)} ${seg[i].y.toFixed(1)}`;
        }
        linePaths.push(d);
        areaPaths.push(
          `${d} L ${seg[seg.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${seg[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`,
        );
      }

      return {
        series: s,
        linePaths,
        areaPaths,
        min: sCount > 0 ? sMin : null,
        max: sCount > 0 ? sMax : null,
        avg: sCount > 0 ? sSum / sCount : null,
        last: sLast,
      };
    });

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => {
      const val = minVal + (maxVal - minVal) * t;
      return { val, y: toY(val) };
    });

    const xTicks =
      n <= 1 || tsSpan <= 0
        ? [{ key: 'only', x: toXByTs(minTs), anchor: 'end' as const, label: fmtClockTime(minTs) }]
        : [0, 0.25, 0.5, 0.75, 1].map((frac, idx) => {
            const ts = Math.round(minTs + tsSpan * frac);
            return {
              key: `t-${idx}`,
              x: toXByTs(ts),
              anchor: (idx === 0 ? 'start' : idx === 4 ? 'end' : 'middle') as
                | 'start'
                | 'middle'
                | 'end',
              label: fmtClockTime(ts),
            };
          });

    return { minVal, maxVal, minTs, maxTs, tsSpan, toX, toY, seriesGeoms, yTicks, xTicks };
  }, [timestamps, series, fixedMin, fixedMax, innerW, innerH, minGapMs]);

  const activeIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < timestamps.length
      ? hoverIdx
      : null;

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!computed || timestamps.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((e.clientX - rect.left) / rect.width) * viewW;
    const clamped = Math.max(padL, Math.min(padL + innerW, relX));
    const ratio = (clamped - padL) / innerW;
    if (computed.tsSpan <= 0) {
      setHoverIdx(timestamps.length - 1);
      return;
    }
    const targetTs = computed.minTs + ratio * computed.tsSpan;
    setHoverIdx(findNearestTimestampIndex(timestamps, targetTs));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!computed || timestamps.length === 0) return;
    const n = timestamps.length;
    const step = e.shiftKey ? Math.max(1, Math.floor(n / 20)) : 1;

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setHoverIdx((prev) => {
        const cur = prev !== null && prev < n ? prev : n - 1;
        return Math.max(0, cur - step);
      });
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setHoverIdx((prev) => {
        const cur = prev !== null && prev < n ? prev : 0;
        return Math.min(n - 1, cur + step);
      });
    } else if (e.key === 'Home') {
      e.preventDefault();
      setHoverIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setHoverIdx(n - 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setHoverIdx(null);
    }
  };

  const formatY = (v: number) => {
    if (yAxisFormat) return yAxisFormat(v);
    if (Math.abs(v) >= 100) return Math.round(v).toString();
    if (Math.abs(v) >= 10) return v.toFixed(0);
    return v.toFixed(1);
  };

  if (!computed) {
    return (
      <div
        className="flex items-center justify-center rounded-md border border-dashed text-xs"
        style={{
          height,
          borderColor: 'var(--border-subtle)',
          color: 'var(--text-muted)',
          backgroundColor: 'var(--bg-inset)',
        }}
      >
        {emptyLabel}
      </div>
    );
  }

  const primary = computed.seriesGeoms[0];
  const fmtSeriesVal = (s: ChartSeries, v: number | null) => {
    if (!isNum(v)) return DASH;
    if (s.format) return s.format(v);
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)}${s.unit ?? ''}`;
  };

  const activeX = activeIdx !== null ? computed.toX(activeIdx) : null;
  const tooltipOnLeft = activeX !== null && activeX > padL + innerW * 0.62;

  const liveAnnouncement =
    activeIdx !== null
      ? `${fmtClockTime(timestamps[activeIdx])}: ${computed.seriesGeoms
          .map((g) => `${g.series.label} ${fmtSeriesVal(g.series, g.series.values[activeIdx] ?? null)}`)
          .join(', ')}`
      : '';

  return (
    <div ref={containerRef} className="relative select-none">
      {/* Compact Stats Header: Legend + Min / Avg / Max */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-3">
          {computed.seriesGeoms.map((g) => (
            <div key={g.series.id} className="flex items-center gap-1.5">
              <span
                className="inline-block h-2 w-2 rounded-full"
                style={{ backgroundColor: g.series.color }}
              />
              <span style={{ color: 'var(--text-secondary)' }}>{g.series.label}</span>
              <span className="mono-num font-semibold" style={{ color: 'var(--text-primary)' }}>
                {fmtSeriesVal(
                  g.series,
                  activeIdx !== null ? (g.series.values[activeIdx] ?? null) : g.last,
                )}
              </span>
            </div>
          ))}
        </div>

        {primary && (
          <div className="mono-num flex items-center gap-3 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span>
              MIN <strong style={{ color: 'var(--text-secondary)' }}>{fmtSeriesVal(primary.series, primary.min)}</strong>
            </span>
            <span>
              AVG <strong style={{ color: 'var(--text-secondary)' }}>{fmtSeriesVal(primary.series, primary.avg)}</strong>
            </span>
            <span>
              MAX <strong style={{ color: 'var(--text-secondary)' }}>{fmtSeriesVal(primary.series, primary.max)}</strong>
            </span>
          </div>
        )}
      </div>

      {/* Interactive Keyboard-Focusable SVG Canvas */}
      <div
        className="relative w-full rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        tabIndex={0}
        role="region"
        aria-label={`${ariaLabel}. Use Left and Right arrow keys to inspect samples.`}
        onFocus={() => {
          if (activeIdx === null && timestamps.length > 0) {
            setHoverIdx(timestamps.length - 1);
          }
        }}
        onBlur={() => setHoverIdx(null)}
        onKeyDown={handleKeyDown}
      >
        <span className="sr-only" aria-live="polite">
          {liveAnnouncement}
        </span>

        <svg
          viewBox={`0 0 ${viewW} ${viewH}`}
          className="block h-auto w-full cursor-crosshair overflow-visible"
          style={{ maxHeight: height }}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            {computed.seriesGeoms.map((g, idx) => (
              <linearGradient
                key={g.series.id}
                id={`${uid}-grad-${idx}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={g.series.color} stopOpacity="0.22" />
                <stop offset="100%" stopColor={g.series.color} stopOpacity="0.01" />
              </linearGradient>
            ))}
          </defs>

          {/* Horizontal Grid + Y Axis */}
          {computed.yTicks.map((t, i) => (
            <g key={i}>
              <line
                x1={padL}
                x2={viewW - padR}
                y1={t.y}
                y2={t.y}
                stroke="var(--grid-line)"
                strokeWidth={1}
              />
              <text
                x={padL - 7}
                y={t.y + 3.5}
                textAnchor="end"
                fontSize={10}
                className="mono-num"
                fill="var(--text-muted)"
              >
                {formatY(t.val)}
              </text>
            </g>
          ))}

          {/* X Axis Time Labels */}
          {computed.xTicks.map((t) => (
            <text
              key={t.key}
              x={t.x}
              y={viewH - 4}
              textAnchor={t.anchor}
              fontSize={10}
              className="mono-num"
              fill="var(--text-muted)"
            >
              {t.label}
            </text>
          ))}

          {/* Series Areas & Lines */}
          {computed.seriesGeoms.map((g, idx) => (
            <g key={g.series.id}>
              {g.series.fillArea !== false &&
                g.areaPaths.map((d, pIdx) => (
                  <path key={`a-${pIdx}`} d={d} fill={`url(#${uid}-grad-${idx})`} />
                ))}
              {g.linePaths.map((d, pIdx) => (
                <path
                  key={`l-${pIdx}`}
                  d={d}
                  fill="none"
                  stroke={g.series.color}
                  strokeWidth={1.75}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
            </g>
          ))}

          {/* Crosshair & Active Points */}
          {activeIdx !== null && activeX !== null && (
            <g>
              <line
                x1={activeX}
                x2={activeX}
                y1={padT}
                y2={padT + innerH}
                stroke="var(--border-strong)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              {computed.seriesGeoms.map((g) => {
                const v = g.series.values[activeIdx];
                if (!isNum(v)) return null;
                const cy = computed.toY(v);
                return (
                  <g key={`dot-${g.series.id}`}>
                    <circle cx={activeX} cy={cy} r={5} fill={g.series.color} opacity={0.22} />
                    <circle
                      cx={activeX}
                      cy={cy}
                      r={2.8}
                      fill={g.series.color}
                      stroke="var(--bg-surface)"
                      strokeWidth={1.2}
                    />
                  </g>
                );
              })}
            </g>
          )}
        </svg>

        {/* Floating Crosshair Tooltip */}
        {activeIdx !== null && activeX !== null && (
          <div
            className="pointer-events-none absolute top-1 z-20 rounded-md px-2.5 py-1.5 text-[11px]"
            style={{
              backgroundColor: 'var(--bg-popover)',
              boxShadow: 'var(--shadow-popover)',
              left: tooltipOnLeft
                ? undefined
                : `${Math.min(72, (activeX / viewW) * 100 + 2)}%`,
              right: tooltipOnLeft
                ? `${Math.min(72, ((viewW - activeX) / viewW) * 100 + 2)}%`
                : undefined,
            }}
          >
            <div className="mono-num mb-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
              {fmtClockTime(timestamps[activeIdx])}
            </div>
            <div className="space-y-0.5">
              {computed.seriesGeoms.map((g) => {
                const val = g.series.values[activeIdx] ?? null;
                return (
                  <div key={g.series.id} className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                      <span
                        className="inline-block h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: g.series.color }}
                      />
                      {g.series.label}
                    </span>
                    <span className="mono-num font-semibold" style={{ color: 'var(--text-primary)' }}>
                      {fmtSeriesVal(g.series, isNum(val) ? val : null)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
