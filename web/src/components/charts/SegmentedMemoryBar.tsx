import { useState } from 'react';
import type { MemoryMetrics, NodeSnapshot } from '@shared/types';
import { fmtGiB, isNum } from '@/lib/format';

export interface DiscreteVramDeviceSummary {
  index: number;
  name: string;
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
}

export interface DiscreteVramSummary {
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  usedPct: number;
  deviceCount: number;
  shortDeviceName: string | null;
  label: string;
  detailLabel: string;
  devices: DiscreteVramDeviceSummary[];
}

function shortDiscreteGpuName(raw: string | null | undefined): string | null {
  const name = (raw ?? '').trim();
  if (!name) return null;
  const cleaned = name
    .replace(/^AMD\s+Radeon\s+AI\s+PRO\s+/i, '')
    .replace(/^AMD\s+Radeon\s+PRO\s+/i, 'PRO ')
    .replace(/^AMD\s+Radeon\s+/i, '')
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .trim();
  return cleaned || name;
}

/**
 * Extracts dedicated discrete GPU VRAM totals for a node (e.g. R9700 on a hybrid
 * LuceBox or discrete NVIDIA/AMD cards on Linux GPU nodes). Returns `null` on pure
 * unified-memory nodes (Apple Silicon, DGX Spark GB10, Strix Halo-only APUs).
 */
export function getDiscreteVramSummary(node: NodeSnapshot): DiscreteVramSummary | null {
  const gpu = node.gpu;
  if (!gpu) return null;

  if (gpu.devices && gpu.devices.length > 0) {
    const discreteDevices = gpu.devices.filter(
      (dev) =>
        dev.unifiedMemory !== true &&
        isNum(dev.vramTotalBytes) &&
        dev.vramTotalBytes > 0 &&
        (isNum(dev.vramUsedBytes) || isNum(dev.vramFreeBytes)),
    );
    if (discreteDevices.length === 0) return null;

    let totalBytes = 0;
    let usedBytes = 0;
    let freeBytes = 0;
    const devices: DiscreteVramDeviceSummary[] = [];

    for (const dev of discreteDevices) {
      const devTotal = dev.vramTotalBytes!;
      const devUsed = isNum(dev.vramUsedBytes)
        ? Math.max(0, dev.vramUsedBytes)
        : Math.max(0, devTotal - Math.max(0, dev.vramFreeBytes ?? 0));
      const devFree = isNum(dev.vramFreeBytes)
        ? Math.max(0, dev.vramFreeBytes)
        : Math.max(0, devTotal - devUsed);
      totalBytes += devTotal;
      usedBytes += devUsed;
      freeBytes += devFree;
      devices.push({
        index: dev.index,
        name: dev.name?.trim() || `GPU ${dev.index}`,
        usedBytes: devUsed,
        totalBytes: devTotal,
        freeBytes: devFree,
      });
    }

    if (totalBytes <= 0) return null;

    const isHybrid =
      Boolean(node.memory?.unified) ||
      gpu.devices.some((dev) => dev.unifiedMemory === true);
    const shortDeviceName =
      devices.length === 1 ? shortDiscreteGpuName(devices[0].name) : null;
    const label =
      devices.length > 1
        ? `${devices.length}× VRAM`
        : isHybrid && shortDeviceName
          ? `VRAM · ${shortDeviceName}`
          : 'VRAM';
    const detailLabel =
      devices.length > 1
        ? `Discrete VRAM (${devices.length} GPUs)`
        : shortDeviceName
          ? `Discrete VRAM · ${shortDeviceName}`
          : 'Discrete VRAM';

    return {
      usedBytes,
      totalBytes,
      freeBytes,
      usedPct: Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100)),
      deviceCount: devices.length,
      shortDeviceName,
      label,
      detailLabel,
      devices,
    };
  }

  // Fallback when gpu.devices is missing/empty on non-unified discrete GPU nodes
  if (
    !node.memory?.unified &&
    isNum(gpu.vramTotalBytes) &&
    gpu.vramTotalBytes > 0 &&
    (isNum(gpu.vramUsedBytes) || isNum(gpu.vramFreeBytes))
  ) {
    const totalBytes = gpu.vramTotalBytes;
    const usedBytes = isNum(gpu.vramUsedBytes)
      ? Math.max(0, gpu.vramUsedBytes)
      : Math.max(0, totalBytes - Math.max(0, gpu.vramFreeBytes ?? 0));
    const freeBytes = isNum(gpu.vramFreeBytes)
      ? Math.max(0, gpu.vramFreeBytes)
      : Math.max(0, totalBytes - usedBytes);
    const shortDeviceName = shortDiscreteGpuName(gpu.name);

    return {
      usedBytes,
      totalBytes,
      freeBytes,
      usedPct: Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100)),
      deviceCount: 1,
      shortDeviceName,
      label: 'VRAM',
      detailLabel: shortDeviceName ? `Discrete VRAM · ${shortDeviceName}` : 'Discrete VRAM',
      devices: [
        {
          index: 0,
          name: gpu.name?.trim() || 'Discrete GPU',
          usedBytes,
          totalBytes,
          freeBytes,
        },
      ],
    };
  }

  return null;
}

export interface DiscreteVramBarProps {
  vram: DiscreteVramSummary;
  compact?: boolean;
  showLegend?: boolean;
}

export function DiscreteVramBar({
  vram,
  compact = false,
  showLegend = false,
}: DiscreteVramBarProps) {
  const [hovered, setHovered] = useState(false);

  const GiB = 1024 ** 3;
  const usedGiB = vram.usedBytes / GiB;
  const totalGiB = vram.totalBytes / GiB;
  const freeGiB = vram.freeBytes / GiB;
  const usedPct = Math.min(100, Math.max(0, vram.usedPct));

  const headroomColor =
    freeGiB < 1.0
      ? 'var(--status-danger)'
      : freeGiB < 2.0
        ? 'var(--status-warning)'
        : 'var(--text-secondary)';

  const usedGiBStr = usedGiB >= 100 ? usedGiB.toFixed(0) : usedGiB.toFixed(1);
  const totalGiBStr = totalGiB >= 100 ? totalGiB.toFixed(0) : totalGiB.toFixed(1);
  const freeGiBStr = freeGiB < 10 ? freeGiB.toFixed(1) : freeGiB.toFixed(0);

  const tooltip = `${vram.detailLabel}: ${fmtGiB(vram.usedBytes)} / ${fmtGiB(vram.totalBytes)} (${usedPct.toFixed(1)}% used · ${fmtGiB(vram.freeBytes)} free)`;

  return (
    <div
      className="relative"
      title={showLegend ? undefined : tooltip}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Header Line */}
      <div
        className={`flex items-baseline justify-between gap-1 leading-tight ${
          compact ? 'mb-0.5 text-[9.5px]' : 'mb-1 text-[11px]'
        }`}
      >
        <div className="flex min-w-0 items-center gap-1">
          <span className="truncate font-medium" style={{ color: 'var(--text-secondary)' }}>
            {showLegend ? vram.detailLabel : vram.label}
          </span>
          {freeGiB < 2.0 && (
            <span
              className="shrink-0 rounded px-1 py-px text-[8.5px] font-semibold uppercase tracking-wide"
              style={{
                backgroundColor:
                  freeGiB < 1.0 ? 'var(--status-danger-soft)' : 'var(--status-warning-soft)',
                color: freeGiB < 1.0 ? 'var(--status-danger)' : 'var(--status-warning)',
              }}
            >
              {freeGiB < 1.0 ? 'tight' : 'low'}
            </span>
          )}
        </div>
        <div className="mono-num shrink-0 whitespace-nowrap text-right">
          <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {usedGiBStr}
          </span>
          <span style={{ color: 'var(--text-muted)' }}>
            /{totalGiBStr}
            {compact ? 'G' : ' GiB'}
          </span>
          <span className="mx-1" style={{ color: 'var(--text-muted)' }}>
            ·
          </span>
          <span style={{ color: headroomColor }}>
            {freeGiBStr}
            {compact ? 'G' : ' GiB'} free
          </span>
          {!compact && (
            <>
              <span className="mx-1" style={{ color: 'var(--text-muted)' }}>
                ·
              </span>
              <span style={{ color: 'var(--text-muted)' }}>{usedPct.toFixed(1)}%</span>
            </>
          )}
        </div>
      </div>

      {/* VRAM Track */}
      <div
        className={`flex w-full overflow-hidden rounded-full ${compact ? 'h-1.5' : 'h-[8px]'}`}
        style={{ backgroundColor: 'var(--bg-track)' }}
      >
        {usedPct > 0.2 && (
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${usedPct}%`,
              backgroundColor: 'var(--mem-gpu)',
            }}
          />
        )}
      </div>

      {/* Optional Inline Legend (used on Node Detail) */}
      {showLegend && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
          <LegendItem color="var(--mem-gpu)" label="VRAM Used" value={fmtGiB(vram.usedBytes)} />
          <LegendItem
            color="var(--bg-track)"
            label="Free Headroom"
            value={fmtGiB(vram.freeBytes)}
            bordered
          />
          <span className="mono-num text-[11px]" style={{ color: 'var(--text-muted)' }}>
            Total {fmtGiB(vram.totalBytes)} ({usedPct.toFixed(1)}%)
          </span>
        </div>
      )}

      {/* Rich Hover Popover */}
      {hovered && !showLegend && (
        <div
          className="pointer-events-none absolute left-0 right-0 top-full z-30 mt-1.5 rounded-lg p-2.5 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-popover)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          <div className="mb-1.5 flex items-center justify-between font-medium">
            <span className="truncate" style={{ color: 'var(--text-primary)' }}>
              {vram.detailLabel}
            </span>
            <span className="mono-num shrink-0 text-[10px]" style={{ color: 'var(--text-muted)' }}>
              {usedPct.toFixed(1)}% used
            </span>
          </div>
          <div className="space-y-1">
            <PopoverRow
              color="var(--mem-gpu)"
              label="Dedicated VRAM Used"
              value={fmtGiB(vram.usedBytes)}
              pct={`${usedPct.toFixed(1)}%`}
            />
            {vram.devices.length > 1 &&
              vram.devices.map((dev) => (
                <PopoverRow
                  key={`${dev.index}-${dev.name}`}
                  color="var(--mem-gpu)"
                  label={`GPU ${dev.index} · ${shortDiscreteGpuName(dev.name) ?? dev.name}`}
                  value={`${fmtGiB(dev.usedBytes)} / ${fmtGiB(dev.totalBytes)}`}
                />
              ))}
            <div className="my-1 border-t" style={{ borderColor: 'var(--border-subtle)' }} />
            <PopoverRow
              color="var(--bg-track)"
              label="Free VRAM Headroom"
              value={fmtGiB(vram.freeBytes)}
              valueColor={headroomColor}
              bordered
            />
          </div>
        </div>
      )}
    </div>
  );
}

export interface SegmentedMemoryBarProps {
  memory: MemoryMetrics | null;
  compact?: boolean;
  showLegend?: boolean;
  label?: string;
}

export function SegmentedMemoryBar({
  memory,
  compact = false,
  showLegend = false,
  label,
}: SegmentedMemoryBarProps) {
  const [hovered, setHovered] = useState(false);

  if (!memory || memory.totalBytes <= 0) {
    return (
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[11px]">
          <span style={{ color: 'var(--text-muted)' }}>Memory</span>
          <span className="mono-num" style={{ color: 'var(--text-muted)' }}>
            —
          </span>
        </div>
        <div
          className="h-2 w-full overflow-hidden rounded-full"
          style={{ backgroundColor: 'var(--bg-track)' }}
        />
      </div>
    );
  }

  const total = memory.totalBytes;
  const avail = isNum(memory.availableBytes)
    ? memory.availableBytes
    : Math.max(0, total - memory.usedBytes);
  const used = Math.max(0, total - avail);

  // Disjoint segment math: GPU compute, CPU/OS apps, Cached/Compressed, Free/Available
  const gpuBytes = Math.min(total, Math.max(0, memory.gpuUsedBytes ?? 0));
  const cachedRaw = Math.max(
    0,
    (memory.cachedBytes ?? 0) + (memory.buffersBytes ?? 0) + (memory.compressedBytes ?? 0),
  );
  // CPU/Apps takes the remainder of active used memory above GPU
  const cpuBytes = isNum(memory.cpuUsedBytes)
    ? Math.max(0, Math.min(total - gpuBytes, memory.cpuUsedBytes))
    : Math.max(0, used - gpuBytes);

  // Cached is shown only up to remaining non-available or total-gpu-cpu slice
  const remainingTrack = Math.max(0, total - gpuBytes - cpuBytes);
  // Reclaimable cache sits inside available/remaining space — display a subtle slice if it doesn't exceed remaining
  const cachedDisplay = Math.min(
    Math.max(0, remainingTrack - Math.max(0, memory.freeBytes ?? 0)),
    cachedRaw,
  );

  const gpuPct = (gpuBytes / total) * 100;
  const cpuPct = (cpuBytes / total) * 100;
  const cachedPct = (cachedDisplay / total) * 100;

  const availGiB = avail / 1024 ** 3;
  const headroomColor =
    memory.pressureLevel === 'critical' || availGiB < 1.5
      ? 'var(--status-danger)'
      : memory.pressureLevel === 'warning' || availGiB < 3.0
        ? 'var(--status-warning)'
        : 'var(--text-secondary)';

  const usedGiBStr = (used / 1024 ** 3).toFixed(1);
  const totalGiBStr = (total / 1024 ** 3).toFixed(0);
  const availGiBStr = availGiB < 10 ? availGiB.toFixed(1) : availGiB.toFixed(0);

  return (
    <div
      className="relative"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Header Line */}
      <div
        className={`flex items-baseline justify-between gap-1 leading-tight ${
          compact ? 'mb-1 text-[9.5px]' : 'mb-1 text-[11px]'
        }`}
      >
        <div className="flex min-w-0 items-center gap-1">
          <span className="truncate font-medium" style={{ color: 'var(--text-secondary)' }}>
            {label ?? (memory.unified ? 'Unified Mem' : 'System RAM')}
          </span>
          {memory.pressureLevel !== 'normal' && memory.pressureLevel !== 'unknown' && (
            <span
              className="shrink-0 rounded px-1 py-px text-[8.5px] font-semibold uppercase tracking-wide"
              style={{
                backgroundColor:
                  memory.pressureLevel === 'critical'
                    ? 'var(--status-danger-soft)'
                    : 'var(--status-warning-soft)',
                color:
                  memory.pressureLevel === 'critical'
                    ? 'var(--status-danger)'
                    : 'var(--status-warning)',
              }}
            >
              {memory.pressureLevel}
            </span>
          )}
        </div>
        <div className="mono-num shrink-0 whitespace-nowrap text-right">
          <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
            {usedGiBStr}
          </span>
          <span style={{ color: 'var(--text-muted)' }}>
            /{totalGiBStr}
            {compact ? 'G' : ' GiB'}
          </span>
          <span className="mx-1" style={{ color: 'var(--text-muted)' }}>
            ·
          </span>
          <span style={{ color: headroomColor }}>{availGiBStr}G avail</span>
        </div>
      </div>

      {/* Disjoint Segmented Track */}
      <div
        className={`flex w-full overflow-hidden rounded-full ${compact ? 'h-1.5' : 'h-[8px]'}`}
        style={{ backgroundColor: 'var(--bg-track)' }}
      >
        {gpuPct > 0.2 && (
          <div
            className="h-full transition-all duration-300"
            style={{
              width: `${gpuPct}%`,
              backgroundColor: 'var(--mem-gpu)',
            }}
          />
        )}
        {cpuPct > 0.2 && (
          <div
            className="h-full transition-all duration-300"
            style={{
              width: `${cpuPct}%`,
              backgroundColor: 'var(--mem-cpu)',
              borderLeft: gpuPct > 0.2 ? '1px solid var(--bg-surface)' : undefined,
            }}
          />
        )}
        {cachedPct > 0.2 && (
          <div
            className="h-full transition-all duration-300"
            style={{
              width: `${cachedPct}%`,
              backgroundColor: 'var(--mem-cached)',
              opacity: 0.72,
              borderLeft:
                gpuPct > 0.2 || cpuPct > 0.2 ? '1px solid var(--bg-surface)' : undefined,
            }}
          />
        )}
      </div>

      {/* Optional Inline Legend (used on Node Detail) */}
      {showLegend && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
          <LegendItem color="var(--mem-gpu)" label="GPU Compute" value={fmtGiB(gpuBytes)} />
          <LegendItem color="var(--mem-cpu)" label="CPU / OS" value={fmtGiB(cpuBytes)} />
          {isNum(memory.cachedBytes) && (
            <LegendItem color="var(--mem-cached)" label="Cached" value={fmtGiB(memory.cachedBytes)} />
          )}
          {isNum(memory.wiredBytes) && memory.wiredBytes > 0 && (
            <LegendItem color="var(--status-violet)" label="Wired" value={fmtGiB(memory.wiredBytes)} />
          )}
          {isNum(memory.compressedBytes) && memory.compressedBytes > 0 && (
            <LegendItem
              color="var(--status-info)"
              label="Compressed"
              value={fmtGiB(memory.compressedBytes)}
            />
          )}
          <LegendItem color="var(--bg-track)" label="Available" value={fmtGiB(avail)} bordered />
        </div>
      )}

      {/* Rich Hover Popover */}
      {hovered && !showLegend && (
        <div
          className="pointer-events-none absolute left-0 right-0 top-full z-30 mt-1.5 rounded-lg p-2.5 text-[11px]"
          style={{
            backgroundColor: 'var(--bg-popover)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          <div className="mb-1.5 flex items-center justify-between font-medium">
            <span style={{ color: 'var(--text-primary)' }}>
              {memory.unified ? 'Unified Pool Breakdown' : 'Memory Breakdown'}
            </span>
            <span className="mono-num text-[10px]" style={{ color: 'var(--text-muted)' }}>
              {((used / total) * 100).toFixed(1)}% used
            </span>
          </div>
          <div className="space-y-1">
            <PopoverRow
              color="var(--mem-gpu)"
              label="GPU Compute Apps"
              value={isNum(memory.gpuUsedBytes) ? fmtGiB(memory.gpuUsedBytes) : '—'}
              pct={isNum(memory.gpuUsedBytes) ? `${gpuPct.toFixed(0)}%` : undefined}
            />
            <PopoverRow
              color="var(--mem-cpu)"
              label="CPU / System"
              value={fmtGiB(cpuBytes)}
              pct={`${cpuPct.toFixed(0)}%`}
            />
            {isNum(memory.cachedBytes) && (
              <PopoverRow
                color="var(--mem-cached)"
                label="Page Cache"
                value={fmtGiB(memory.cachedBytes)}
              />
            )}
            {isNum(memory.wiredBytes) && memory.wiredBytes > 0 && (
              <PopoverRow
                color="var(--status-violet)"
                label="Wired"
                value={fmtGiB(memory.wiredBytes)}
              />
            )}
            {isNum(memory.compressedBytes) && memory.compressedBytes > 0 && (
              <PopoverRow
                color="var(--status-info)"
                label="Compressed"
                value={fmtGiB(memory.compressedBytes)}
              />
            )}
            <div
              className="my-1 border-t"
              style={{ borderColor: 'var(--border-subtle)' }}
            />
            <PopoverRow
              color="var(--bg-track)"
              label="Available Headroom"
              value={fmtGiB(avail)}
              valueColor={headroomColor}
              bordered
            />
            {isNum(memory.swapTotalBytes) && memory.swapTotalBytes > 0 && (
              <PopoverRow
                color="var(--mem-swap)"
                label="Swap Used"
                value={`${fmtGiB(memory.swapUsedBytes ?? 0)} / ${fmtGiB(memory.swapTotalBytes)}`}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function LegendItem({
  color,
  label,
  value,
  bordered = false,
}: {
  color: string;
  label: string;
  value: string;
  bordered?: boolean;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span
        className="inline-block h-2 w-2 rounded-xs"
        style={{
          backgroundColor: color,
          border: bordered ? '1px solid var(--border-default)' : undefined,
        }}
      />
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span className="mono-num font-medium" style={{ color: 'var(--text-primary)' }}>
        {value}
      </span>
    </div>
  );
}

function PopoverRow({
  color,
  label,
  value,
  pct,
  valueColor,
  bordered = false,
}: {
  color: string;
  label: string;
  value: string;
  pct?: string;
  valueColor?: string;
  bordered?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1.5">
        <span
          className="inline-block h-2 w-2 rounded-xs"
          style={{
            backgroundColor: color,
            border: bordered ? '1px solid var(--border-default)' : undefined,
          }}
        />
        <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
      </div>
      <div className="mono-num flex items-center gap-1.5">
        {pct && (
          <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
            {pct}
          </span>
        )}
        <span className="font-medium" style={{ color: valueColor ?? 'var(--text-primary)' }}>
          {value}
        </span>
      </div>
    </div>
  );
}
