export type RulerOrientation = 'top' | 'left';

/** Placeholder for a 16px ruler along the top or left edge of the canvas. */
export function Rulers({ orientation }: { orientation: RulerOrientation }) {
  return (
    <section
      className={`slot slot--ruler slot--ruler-${orientation}`}
      data-slot={`ruler-${orientation}`}
      aria-label={orientation === 'top' ? 'Horizontal ruler' : 'Vertical ruler'}
    >
      <span className="caption">PX</span>
    </section>
  );
}
