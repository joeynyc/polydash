import { isNum } from '@/lib/format';

export interface MicroBarProps {
  value: number | null | undefined;
  max?: number;
  color?: string;
  warnAt?: number;
  dangerAt?: number;
  height?: number;
  className?: string;
}

export function MicroBar({
  value,
  max = 100,
  color = 'var(--accent)',
  warnAt,
  dangerAt,
  height = 4,
  className = '',
}: MicroBarProps) {
  const pct = isNum(value) && max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;

  let barColor = color;
  if (isNum(value)) {
    if (dangerAt !== undefined && value >= dangerAt) {
      barColor = 'var(--status-danger)';
    } else if (warnAt !== undefined && value >= warnAt) {
      barColor = 'var(--status-warning)';
    }
  }

  return (
    <div
      className={`w-full overflow-hidden rounded-full ${className}`}
      style={{ height, backgroundColor: 'var(--bg-track)' }}
    >
      {isNum(value) && pct > 0 && (
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{
            width: `${pct}%`,
            backgroundColor: barColor,
          }}
        />
      )}
    </div>
  );
}
