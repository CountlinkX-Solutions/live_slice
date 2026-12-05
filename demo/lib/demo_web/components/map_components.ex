defmodule DemoWeb.MapComponents do
  @moduledoc """
  The side panel shared by the two map pages, `DemoWeb.MapLive` and
  `DemoWeb.MapClientLive`: the selected feature, the layer toggles, the tile
  loader's status with the dataset version, and the traffic counters. Each
  part is a hook element under `phx-update="ignore"` that reads the `map`
  store; the server renders it once.
  """
  use DemoWeb, :html

  # The colour of each category's points, as map_hook.js draws them.
  @colors %{"sensor" => "#2563eb", "camera" => "#dc2626", "beacon" => "#16a34a"}

  attr :categories, :list, required: true
  attr :version, :integer, required: true

  def side_panel(assigns) do
    assigns = assign(assigns, :colors, @colors)

    ~H"""
    <aside class="panel" aria-label="Map state">
      <section class="panel-section">
        <h2 class="panel-title">Selected feature</h2>
        <div id="detail-panel" phx-hook="DetailPanel" phx-update="ignore" class="mt-2 text-sm"></div>
      </section>

      <section class="panel-section">
        <h2 class="panel-title">Layers</h2>
        <div id="layer-toggles" phx-hook="LayerToggles" phx-update="ignore" class="mt-2 space-y-1.5">
          <label
            :for={category <- @categories}
            class="flex cursor-pointer items-center gap-2.5 text-sm"
          >
            <input type="checkbox" class="checkbox checkbox-sm" name={category} checked />
            <span class="swatch" style={"background-color: #{Map.get(@colors, category, "#6b7280")}"}></span>
            {category}
          </label>
        </div>
      </section>

      <section class="panel-section">
        <h2 class="panel-title">Tiles</h2>
        <dl id="loader-status" phx-hook="LoaderStatus" phx-update="ignore" class="readout mt-2">
          <dt>Loaded for this view</dt>
          <dd data-status="loaded">-</dd>
          <dt>Read from IndexedDB</dt>
          <dd data-status="fromCache">0</dd>
          <dt>Fetched over HTTP</dt>
          <dd data-status="fromNetwork">0</dd>
          <dt>Failed</dt>
          <dd data-status="failed">0</dd>
        </dl>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
          <span class="text-base-content/70">
            Dataset version
            <span id="dataset-version" class="ml-1 font-medium tabular-nums text-base-content">
              {@version}
            </span>
          </span>
          <button type="button" class="btn btn-sm btn-line" phx-click="publish_version">
            Publish a new version
          </button>
        </div>
      </section>

      <section class="panel-section">
        <h2 class="panel-title">Traffic</h2>
        <dl id="traffic" phx-hook="TrafficCounter" phx-update="ignore" class="readout mt-2">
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
