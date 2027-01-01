export const fixtures = [
  { name: '1080p30', width: 1920, height: 1080, gop: 30 },
  { name: '4k30', width: 3840, height: 2160, gop: 30 },
  { name: '4k30-long-gop', width: 3840, height: 2160, gop: 240 },
] as const;

export type Fixture = (typeof fixtures)[number];
export const sourceFrames = 1800;
export const ticksPerSecond = 10_000_000;

export interface Budget {
  limit: number;
  unit: string;
}

export function budgets(fixture: Fixture) {
  const hd = fixture.height === 1080;
  return {
    seek: { limit: hd ? 150 : 250, unit: 'ms' },
    drops: { limit: hd ? 1 : 2, unit: '%' },
    memory: { limit: hd ? 256 : 512, unit: 'MiB' },
    ui: { limit: hd ? 33 : 50, unit: 'ms' },
    longTasks: { limit: 0, unit: 'tasks over 50 ms' },
  };
}

export function compare(measured: number | null, budget: Budget, unverified?: string) {
  return {
    ...budget,
    measured,
    status:
      unverified || measured === null ? 'UNVERIFIED' : measured <= budget.limit ? 'PASS' : 'MISS',
    ...(unverified ? { reason: unverified } : {}),
  };
}

export function p95(values: (number | null)[]): number | null {
  const sorted = [...values].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null;
}

// Different, reproducible orders per repeat. The long-GOP order ends near different GOP tails.
export function seekOrder(fixture: Fixture, repeat: number): number[] {
  const order: number[] = [];
  let seed = 198 + repeat;
  while (order.length < 30) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const frame =
      fixture.gop === 240
        ? 240 * (seed % 7) + 180 + ((seed >>> 8) % 59)
        : 1 + (seed % (sourceFrames - 2));
    if (!order.includes(frame)) order.push(frame);
  }
  return order;
}
