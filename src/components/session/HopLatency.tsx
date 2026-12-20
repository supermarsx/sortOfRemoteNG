function formatHopSetup(ms: number) {
  if (ms === 0) return "<1 ms";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

export function HopLatency({ ms }: { ms?: number }) {
  const measured = ms !== undefined;
  const duration = measured ? formatHopSetup(ms) : "Unavailable";
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[11px] tabular-nums"
      title="Elapsed connection setup time, including negotiation"
      aria-label={`Hop setup time: ${duration}`}
    >
      <span aria-hidden="true" className="flex h-3 items-end gap-px">
        {[3, 6, 9].map((height, index) => (
          <span
            key={height}
            className={`w-[3px] rounded-sm bg-current ${measured && index < (ms < 100 ? 3 : ms < 500 ? 2 : 1) ? "text-primary" : "opacity-25"}`}
            style={{ height }}
          />
        ))}
      </span>
      Setup {measured ? duration : "—"}
    </span>
  );
}
