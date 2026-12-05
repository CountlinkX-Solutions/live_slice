defmodule DemoWeb.MapClientLive do
  @moduledoc """
  The map page of `/` with its features table computed in the browser.

  Same map, tiles, layer toggles, detail panel and counters as
  `DemoWeb.MapLive`, on the same `map` store, but nothing is mirrored: the
  `ClientFeatureTable` hook (`assets/js/client_table.js`) lists the features
  of the visible layers in view from the tiles the chunk loader already put
  in the store, so a pan, a layer toggle or a selection sends nothing over the
  websocket. The server only patches `featuresVersion`, which the loader
  needs, on mount and when a new dataset version is published.

  Both pages share the `map` store, created once in `app.js`: a live
  navigation between them keeps the viewport, the layers and the selection.
  Coming back to `/`, its bridge pushes the mirrored keys that differ from
  the store's initial state, so the server table catches up at once.
  """
  use DemoWeb, :live_view

  # No mirror and no actions: the bridge only receives the version patches.
  use LiveSlice, store: :map

  alias Demo.Features

  @topic "features:version"

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    socket =
      assign(socket,
        page_title: "Map (client table)",
        categories: Features.categories(),
        version: Features.version()
      )

    if connected?(socket) do
      Phoenix.PubSub.subscribe(Demo.PubSub, @topic)
      {:ok, LiveSlice.patch(socket, :map, %{featuresVersion: socket.assigns.version})}
    else
      {:ok, socket}
    end
  end

  # The same version topic as `/`: a version published on either page
  # reaches every open map page of both kinds.
  @impl Phoenix.LiveView
  def handle_event("publish_version", _params, socket) do
    Phoenix.PubSub.broadcast(Demo.PubSub, @topic, {:features_version, Features.bump_version()})
    {:noreply, socket}
  end

  @impl Phoenix.LiveView
  def handle_info({:features_version, version}, socket) do
    {:noreply,
     socket
     |> assign(version: version)
     |> LiveSlice.patch(:map, %{featuresVersion: version})}
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:map_client} wide>
      <LiveSlice.bridge id="map-store" module={__MODULE__} />

      <Layouts.intro page={:map_client}>
        <:lede id="client-table-note">
          This page sends nothing to the server on a pan, zoom, layer toggle or selection: the
          table is computed in your browser from the tiles the map loaded, while
          <.link navigate={~p"/"}>Map (server table)</.link>
          sends every pan and layer toggle and gets the rows back.
        </:lede>
        <:step>
          Pan, zoom, turn a layer off or select a row, and watch the mirror events counter stay put.
        </:step>
        <:step>Watch the time each pass over the loaded points takes, above the table.</:step>
        <:step>
          Go to Map (server table) and back: moving between the two map pages keeps the viewport,
          the layers and the selection.
        </:step>
      </Layouts.intro>

      <Layouts.example tall>
        <DemoWeb.MapComponents.version_control version={@version} />

        <div id="map" phx-hook="FeatureMap" phx-update="ignore" class="example-main example-map">
        </div>

        <DemoWeb.MapComponents.side_panel categories={@categories} />

        <%!-- Drawn by the hook from the store; the server renders it once. --%>
        <section
          id="client-table"
          phx-hook="ClientFeatureTable"
          phx-update="ignore"
          class="example-below"
          aria-label="Features in view"
        >
          <div class="example-caption">
            <%!-- The hook replaces this text, so it is written without spaces around it. --%>
            <p data-role="summary" phx-no-format>Waiting for the map viewport.</p>
            <p data-role="timing" class="tabular-nums"></p>
          </div>
          <div class="table-scroll">
            <table class="table table-sm data-table">
              <thead>
                <tr>
                  <th>Id</th>
                  <th>Name</th>
                  <th>Category</th>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody data-role="rows"></tbody>
            </table>
          </div>
        </section>
      </Layouts.example>

      <Layouts.calls page={:map_client} />
    </Layouts.app>
    """
  end
end
