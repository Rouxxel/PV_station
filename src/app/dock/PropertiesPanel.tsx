/** Placeholder dock module: header strip with its title, empty dot-matrix body. */
export function PropertiesPanel() {
  return (
    <section className="slot slot--column grain" data-slot="properties" aria-label="Properties">
      <div className="dock-panel__header">
        <span className="caption">PROPERTIES</span>
      </div>
      <div className="dock-panel__body dot-matrix" />
    </section>
  );
}
