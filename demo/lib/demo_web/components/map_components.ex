defmodule DemoWeb.MapComponents do
  @moduledoc """
  The parts shared by the two map pages, `DemoWeb.MapLive` and
  `DemoWeb.MapClientLive`: the dataset version with its Publish button, in
  the header row of the live example, and the side panel with the selected
  feature, the layer toggles, the tile loader's status and the traffic
  counters. Each part of the panel is a hook element under
  `phx-update="ignore"` that reads the `map` store; the server renders it once.
  """
  use DemoWeb, :html

  # The colour of each category's points, as map_hook.js draws them.
  @colors %{"sensor" => "#2563eb", "camera" => "#dc2626", "beacon" => "#16a34a"}

  attr :version, :integer, required: true

  def version_control(assigns) do
    ~H"""
    <div class="example-controls">
      <span class="text-muted">
        Dataset version <span id="dataset-version" class="counter-value">{@version}</span>
      </span>
      <button type="button" class="btn btn-sm btn-line" phx-click="publish_version">
        Publish a new version
      </button>
    </div>
    """
  end

  attr :categories, :list, required: true

  def side_panel(assigns) do
    assigns = assign(assigns, :colors, @colors)

    ~H"""
    <aside class="example-state" aria-label="Map state">
      <section class="state-section">
        <h3 class="state-heading">Selected feature</h3>
        <div id="detail-panel" phx-hook="DetailPanel" phx-update="ignore"></div>
      </section>

      <section class="state-section">
        <h3 class="state-heading">Layers</h3>
        <div id="layer-toggles" phx-hook="LayerToggles" phx-update="ignore" class="layer-list">
          <label :for={category <- @categories} class="layer-toggle">
            <input type="checkbox" class="checkbox checkbox-sm" name={category} checked />
            <span class="swatch" style={"background-color: #{Map.get(@colors, category, "#6b7280")}"}></span>
            {category}
          </label>
        </div>
      </section>

      <section class="state-section">
        <h3 class="state-heading">Tiles</h3>
        <dl id="loader-status" phx-hook="LoaderStatus" phx-update="ignore" class="readout">
          <dt>Loaded for this view</dt>
          <dd data-status="loaded">-</dd>
          <dt>Read from IndexedDB</dt>
          <dd data-status="fromCache">0</dd>
          <dt>Fetched over HTTP</dt>
          <dd data-status="fromNetwork">0</dd>
          <dt>Failed</dt>
          <dd data-status="failed">0</dd>
        </dl>
      </section>

      <section class="state-section">
        <h3 class="state-heading">Traffic</h3>
        <dl id="traffic" phx-hook="TrafficCounter" phx-update="ignore" class="readout">
          <dt>Store updates in the browser</dt>
          <dd data-count="storeUpdates">0</dd>
          <dt>Mirror events sent to the server</dt>
          <dd data-count="mirrorEvents">0</dd>
          <dt>Data fetches over HTTP</dt>
          <dd data-count="fetches">0</dd>
        </dl>
      </section>
    </aside>
    """
  end
end
