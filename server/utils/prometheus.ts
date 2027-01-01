export interface PromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export class PromRegistry {
  private byName = new Map<string, PromSample[]>();

  add(sample: PromSample): void {
    let list = this.byName.get(sample.name);
    if (!list) {
      list = [];
      this.byName.set(sample.name, list);
    }
    list.push(sample);
  }

  hasPrefix(prefix: string): boolean {
    for (const key of this.byName.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  getMatchingNames(pattern: RegExp): string[] {
    const matches: string[] = [];
    for (const key of this.byName.keys()) {
      if (pattern.test(key)) matches.push(key);
    }
    matches.sort();
    return matches;
  }

  getAll(name: string): PromSample[] {
    return this.byName.get(name) ?? [];
  }

  /**
   * Returns first matching metric value (or sum if multiple label series exist
   * and no filter is given).
   */
  getValue(
    name: string,
    labelFilter?: Record<string, string>,
    mode: "first" | "sum" = "first",
  ): number | null {
    const samples = this.byName.get(name);
    if (!samples || samples.length === 0) return null;
    let sum = 0;
    let found = false;
    for (const s of samples) {
      if (labelFilter) {
        let match = true;
        for (const [k, v] of Object.entries(labelFilter)) {
          if (s.labels[k] !== v) {
            match = false;
            break;
          }
        }
        if (!match) continue;
      }
      if (!Number.isFinite(s.value)) continue;
      if (mode === "first") return s.value;
      sum += s.value;
      found = true;
    }
    return found ? sum : null;
  }

  /**
   * First non-null value from a list of candidate metric names.
   */
  getFirstOf(
    names: string[],
    labelFilter?: Record<string, string>,
    mode: "first" | "sum" = "first",
  ): number | null {
    for (const n of names) {
      const val = this.getValue(n, labelFilter, mode);
      if (val !== null) return val;
    }
    return null;
  }

  /**
   * Estimate a quantile (e.g. 0.5 or 0.95) from a Prometheus histogram's *_bucket series.
   */
  getHistogramQuantile(
    baseName: string,
    quantile: number,
    labelFilter?: Record<string, string>,
  ): number | null {
    const bucketName = baseName.endsWith("_bucket")
      ? baseName
      : `${baseName}_bucket`;
    const samples = this.byName.get(bucketName);
    if (!samples || samples.length === 0) return null;

    // Aggregate across non-le labels (if multiple series match filter)
    const bucketMap = new Map<number, number>();
    for (const s of samples) {
      if (labelFilter) {
        let match = true;
        for (const [k, v] of Object.entries(labelFilter)) {
          if (s.labels[k] !== v) {
            match = false;
            break;
          }
        }
        if (!match) continue;
      }
      const leStr = s.labels["le"];
      if (leStr === undefined) continue;
      const le = leStr === "+Inf" ? Infinity : Number(leStr);
      if (Number.isNaN(le)) continue;
      bucketMap.set(le, (bucketMap.get(le) ?? 0) + s.value);
    }

    if (bucketMap.size === 0) return null;
    const sorted = Array.from(bucketMap.entries()).sort((a, b) => a[0] - b[0]);
    const total = sorted[sorted.length - 1][1];
    if (total <= 0) return null;

    const rank = quantile * total;
    let prevBound = 0;
    let prevCount = 0;
    for (const [bound, count] of sorted) {
      if (count >= rank) {
        if (!Number.isFinite(bound)) {
          return prevBound;
        }
        const deltaCount = count - prevCount;
        if (deltaCount <= 0) return bound;
        const frac = (rank - prevCount) / deltaCount;
        return prevBound + (bound - prevBound) * frac;
      }
      prevBound = bound;
      prevCount = count;
    }
    return prevBound;
  }
}

const LINE_RE =
  /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?Inf|NaN)(?:\s+\d+)?$/;

// The lookbehind tries each run of name characters once, so a long run stays linear.
const LABEL_RE = /(?<![a-zA-Z0-9_])\d*([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;

export function parsePrometheusText(text: string): PromRegistry {
  const reg = new PromRegistry();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    const m = LINE_RE.exec(raw);
    if (!m) continue;
    const name = m[1];
    const labelStr = m[2];
    const valStr = m[3];
    const value =
      valStr === "+Inf" || valStr === "Inf"
        ? Infinity
        : valStr === "-Inf"
          ? -Infinity
          : valStr === "NaN"
            ? NaN
            : Number(valStr);
    if (Number.isNaN(value)) continue;

    const labels: Record<string, string> = {};
    if (labelStr) {
      LABEL_RE.lastIndex = 0;
      let lm: RegExpExecArray | null;
      while ((lm = LABEL_RE.exec(labelStr)) !== null) {
        labels[lm[1]] = lm[2]
          .replace(/\\n/g, "\n")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
      }
    }

    reg.add({ name, labels, value });
  }
  return reg;
}
