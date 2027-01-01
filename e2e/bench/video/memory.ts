import { compare, type Budget } from './workloads';

interface MemorySample {
  at: number;
  bytes: number;
  processes: number;
  queryMs: number;
}

export async function memoryBudget(
  path: string | undefined,
  budget: Budget,
  idle: { start: number; end: number },
  runs: { startedEpochMs: number; endedEpochMs: number }[],
) {
  if (!path) return compare(null, budget, 'No Windows private working-set capture');
  if (!runs.length) return compare(null, budget, 'No valid memory workload window');
  const fs = (await import('node:fs/promises' as string)) as {
    readFile(path: string, encoding: 'utf8'): Promise<string>;
  };
  let samples: MemorySample[];
  try {
    const log = await fs.readFile(path, 'utf8');
    // The sampler may be writing the last row. Only parse newline-terminated records.
    samples = log
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as MemorySample);
  } catch {
    return compare(null, budget, 'The memory sampler log is missing or unreadable');
  }
  const within = (start: number, end: number) =>
    samples.filter(({ at }) => at >= start && at <= end);
  const baseline = within(idle.start, idle.end);
  const workloads = runs.map(({ startedEpochMs, endedEpochMs }) => ({
    start: startedEpochMs,
    end: endedEpochMs,
    samples: within(startedEpochMs, endedEpochMs),
  }));
  const complete = (window: { start: number; end: number; samples: MemorySample[] }) => {
    const { start, end, samples } = window;
    const times = [start, ...samples.map(({ at }) => at), end];
    return (
      samples.length >= 3 &&
      samples.every(
        ({ bytes, processes, queryMs }) =>
          Number.isFinite(bytes) && bytes > 0 && processes >= 2 && queryMs >= 0 && queryMs <= 250,
      ) &&
      times.slice(1).every((at, i) => at >= times[i]! && at - times[i]! <= 500)
    );
  };
  if (!complete({ ...idle, samples: baseline }) || workloads.some((run) => !complete(run))) {
    return compare(null, budget, 'The sampler missed the idle baseline or a workload window');
  }
  const idleBytes = baseline.map(({ bytes }) => bytes).sort((a, b) => a - b)[
    Math.floor(baseline.length / 2)
  ]!;
  const peakBytes = Math.max(
    ...workloads.flatMap(({ samples }) => samples.map(({ bytes }) => bytes)),
  );
  const delta = Math.max(0, peakBytes - idleBytes) / (1024 * 1024);
  return {
    ...compare(
      delta,
      budget,
      delta <= budget.limit ? 'A sampled peak can miss short-lived helpers' : undefined,
    ),
    idleBytes,
    peakBytes,
    idleSamples: baseline.length,
    workloadSamples: workloads.map(({ samples }) => samples.length),
  };
}
