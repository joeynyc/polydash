import { useId, useMemo } from 'react';

export interface SparklineProps {
  values: Array<number | null | undefined>;
  width?: number;
  height?: number;
  color?: string;
  strokeWidth?: number;
  showArea?: boolean;
  showDot?: boolean;
  min?: number;
  max?: number;
  className?: string;
}

export function Sparkline({
  values,
  width = 120,
  height = 28,
  color = 'var(--accent)',
  strokeWidth = 1.6,
  showArea = true,
  showDot = true,
  min: fixedMin,
  max: fixedMax,
  className = '',
}: SparklineProps) {
  const gradId = useId().replace(/:/g, '');

  const geometry = useMemo(() => {
    const valid = values
      .map((v, i) => (typeof v === 'number' && Number.isFinite(v) ? { i, v } : null))
      .filter((x): x is { i: number; v: number } => x !== null);

    if (valid.length === 0) return null;

    const padX = showDot ? 3.5 : 1.5;
    const padY = 3;
    const innerW = Math.max(1, width - padX * 2);
    const innerH = Math.max(1, height - padY * 2);

    let minVal = fixedMin ?? Math.min(...valid.map((p) => p.v));
    let maxVal = fixedMax ?? Math.max(...valid.map((p) => p.v));
    if (maxVal - minVal < 1e-6) {
      if (maxVal === 0) {
        maxVal = 1;
      } else {
        minVal = Math.max(0, minVal * 0.85);
        maxVal = maxVal * 1.15;
      }
    }

    const n = Math.max(values.length - 1, 1);
    const toX = (idx: number) => padX + (idx / n) * innerW;
    const toY = (val: number) => {
      const clamped = Math.max(minVal, Math.min(maxVal, val));
      const ratio = (clamped - minVal) / (maxVal - minVal);
      return padY + innerH - ratio * innerH;
    };

    // Build segments split on null gaps
    const segments: Array<Array<{ x: number; y: number }>> = [];
    let current: Array<{ x: number; y: number }> = [];

    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (typeof v === 'number' && Number.isFinite(v)) {
        current.push({ x: toX(i), y: toY(v) });
      } else if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    }
    if (current.length > 0) segments.push(current);

    const linePaths: string[] = [];
    const areaPaths: string[] = [];
    const bottomY = height - 1;

    for (const seg of segments) {
      if (seg.length === 1) {
        const pt = seg[0];
        linePaths.push(`M ${Math.max(padX, pt.x - 1).toFixed(2)} ${pt.y.toFixed(2)} L ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`);
        continue;
      }
      // Smooth Catmull-Rom / midpoint quadratic curve for crisp telemetry trace
      let d = `M ${seg[0].x.toFixed(2)} ${seg[0].y.toFixed(2)}`;
      for (let i = 1; i < seg.length - 1; i++) {
        const midX = (seg[i].x + seg[i + 1].x) / 2;
        const midY = (seg[i].y + seg[i + 1].y) / 2;
        d += ` Q ${seg[i].x.toFixed(2)} ${seg[i].y.toFixed(2)} ${midX.toFixed(2)} ${midY.toFixed(2)}`;
      }
      const last = seg[seg.length - 1];
      d += ` L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`;
      linePaths.push(d);

      const first = seg[0];
      areaPaths.push(`${d} L ${last.x.toFixed(2)} ${bottomY} L ${first.x.toFixed(2)} ${bottomY} Z`);
    }

    const lastSeg = segments[segments.length - 1];
    const lastPt = lastSeg[lastSeg.length - 1];

    return { linePaths, areaPaths, lastPt };
  }, [values, width, height, fixedMin, fixedMax, showDot]);

  if (!geometry) {
    return (
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className={`overflow-visible ${className}`}
        aria-hidden="true"
      >
        <line
          x1={2}
          x2={width - 2}
          y1={height / 2}
          y2={height / 2}
          stroke="var(--border-subtle)"
          strokeDasharray="2 3"
          strokeWidth={1}
        />
      </svg>
    );
  }

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={`overflow-visible block ${className}`}
      aria-hidden="true"
    >
      {showArea && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.26" />
            <stop offset="100%" stopColor={color} stopOpacity="0.01" />
          </linearGradient>
        </defs>
      )}
      {showArea &&
        geometry.areaPaths.map((d, idx) => (
          <path key={`a-${idx}`} d={d} fill={`url(#${gradId})`} stroke="none" />
        ))}
      {geometry.linePaths.map((d, idx) => (
        <path
          key={`l-${idx}`}
          d={d}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {showDot && geometry.lastPt && (
        <g>
          <circle
            cx={geometry.lastPt.x}
            cy={geometry.lastPt.y}
            r={4.2}
            fill={color}
            opacity={0.22}
          />
          <circle
            cx={geometry.lastPt.x}
            cy={geometry.lastPt.y}
            r={2.1}
            fill={color}
          />
        </g>
      )}
    </svg>
  );
}
