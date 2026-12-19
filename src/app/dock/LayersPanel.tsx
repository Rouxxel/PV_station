/** Placeholder dock module: header strip with its title, empty dot-matrix body. */
export function LayersPanel() {
  return (
    <section className="slot slot--column grain" data-slot="layers" aria-label="Layers">
      <div className="dock-panel__header">
        <span className="caption">LAYERS</span>
      </div>
      <div className="dock-panel__body dot-matrix" />
    </section>
  );
}
