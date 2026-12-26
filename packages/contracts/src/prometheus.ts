export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export function metric(name: string, type: "gauge" | "counter", value: number): string {
  return `# TYPE ${name} ${type}\n${name} ${value}\n`;
}

/** Fixed buckets and a single series per process keep memory and scrape size bounded. */
export function histogram(name: string, bounds: readonly number[]) {
  const buckets = bounds.map(() => 0);
  let count = 0;
  let sum = 0;
  return {
    observe(value: number) {
      if (!Number.isFinite(value) || value < 0) return;
      count += 1;
      sum += value;
      bounds.forEach((bound, index) => {
        if (value <= bound) buckets[index]! += 1;
      });
    },
    render() {
      return `# TYPE ${name} histogram\n` +
        bounds.map((bound, index) => `${name}_bucket{le="${bound}"} ${buckets[index]}\n`).join("") +
        `${name}_bucket{le="+Inf"} ${count}\n${name}_sum ${sum}\n${name}_count ${count}\n`;
    },
  };
}

export const LATENCY_SECONDS_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];
