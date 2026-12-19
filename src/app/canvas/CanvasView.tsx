/**
 * Placeholder for the canvas viewport. The pasteboard is a colour-critical zone:
 * flat neutral grey, no grain, no pattern, no accents.
 */
export function CanvasView() {
  return (
    <section className="pasteboard" data-slot="canvas" aria-label="Canvas">
      <span className="caption">CANVAS</span>
    </section>
  );
}
