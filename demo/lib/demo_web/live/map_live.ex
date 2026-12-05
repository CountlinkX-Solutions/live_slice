defmodule DemoWeb.MapLive do
  @moduledoc """
  A MapLibre map, a detail panel and a table sharing one client-side store.

  Selection, layer visibility and the loaded features live only in the
  browser store `map` (see `assets/js/map_store.js`). The map hook loads the
  features of its viewport by tiles, with the chunk loader of
  `live_slice/data`, from `GET /api/features/tile/:z/:x/:y` in the binary
  columnar format, and keeps them in IndexedDB across reloads. The server
  learns the viewport through the mirror and renders the table rows for it,
  and tells the loader which dataset version to load by patching
  `featuresVersion`; publishing a new version patches it into every open map
  page through PubSub.

  The map hides the points of a layer turned off by itself, in the browser;
  `layers` is mirrored too, so that the table lists only the features of the
  visible layers. The server keeps the last viewport and the visible
  categories, and recomputes the rows when either arrives. It mounts with
  every layer visible, the store's initial `layers`, since the bridge pushes a
  mirrored key on mount only when it differs from that initial state. Hiding
  the layer of the selected feature leaves the selection alone: it is the
  store's, and the detail panel still shows it; its row is just not listed.
  """
  use DemoWeb, :live_view

  # `layers` changes on a click, not in bursts: no debounce, so the table
  # follows the map at once.
  use LiveSlice, store: :map, mirror: [:layers, viewport: [debounce: 300]]

  alias Demo.Features

  @max_rows 50
  @topic "features:version"

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    socket =
      assign(socket,
        page_title: "Map (server table)",
        categories: Features.categories(),
        visible: Features.categories(),
        bbox: nil,
        rows: [],
        total: nil,
        version: Features.version()
      )

    if connected?(socket) do
      Phoenix.PubSub.subscribe(Demo.PubSub, @topic)
      {:ok, LiveSlice.patch(socket, :map, %{featuresVersion: socket.assigns.version})}
    else
      {:ok, socket}
    end
  end

  @impl LiveSlice
  def handle_store(:viewport, value, socket) do
    case Features.normalize_bbox(value) do
      {:ok, bbox} -> {:noreply, socket |> assign(bbox: bbox) |> assign_rows()}
      :error -> {:noreply, socket}
    end
  end

  def handle_store(:layers, value, socket) do
    case visible_categories(value) do
      {:ok, visible} -> {:noreply, socket |> assign(visible: visible) |> assign_rows()}
      :error -> {:noreply, socket}
    end
  end

  defp assign_rows(%{assigns: %{bbox: nil}} = socket), do: socket

  defp assign_rows(socket) do
    {rows, total} = Features.window(socket.assigns.bbox, @max_rows, socket.assigns.visible)
    assign(socket, rows: rows, total: total)
  end

  # The store's `layers`: a map of category name to boolean. As on the map, a
  # category is hidden only when its value is `false`, so a missing one stays
  # visible. Any other value (an unknown name, a value that is not a boolean,
  # not a map) is ignored and the last visible categories are kept. Names are
  # compared as strings, never made into atoms.
  defp visible_categories(layers) when is_map(layers) do
    categories = Features.categories()

    if Enum.all?(layers, fn {name, visible} -> name in categories and is_boolean(visible) end) do
      {:ok, Enum.reject(categories, &(Map.get(layers, &1) == false))}
    else
      :error
    end
  end

  defp visible_categories(_layers), do: :error

  # Stands for a new import of the dataset: every open map page gets the new
  # version, and its loader fetches the tiles again under new URLs.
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
    <Layouts.app flash={@flash} active={:map} wide>
      <LiveSlice.bridge id="map-store" module={__MODULE__} />

      <Layouts.intro page={:map}>
        <:step>
          Pan and zoom the map while watching the Traffic counters: a pan sends one mirror event
          once the map stops, which the server answers with the rows in view.
        </:step>
        <:step>Click a point or a row: a selection never leaves the browser.</:step>
        <:step>Turn layers off: the table lists only the features of the visible layers.</:step>
        <:step>
          Press <strong>Publish a new version</strong>: every open map page fetches its tiles again.
        </:step>
      </Layouts.intro>

      <Layouts.example tall>
        <DemoWeb.MapComponents.version_control version={@version} />

        <div id="map" phx-hook="FeatureMap" phx-update="ignore" class="example-main example-map">
        </div>

        <DemoWeb.MapComponents.side_panel categories={@categories} />

        <section class="example-below" aria-label="Features in view">
          <p id="row-summary" class="example-caption">
            <%= cond do %>
              <% is_nil(@total) -> %>
                Waiting for the map viewport.
              <% @visible == [] -> %>
                No layer is visible.
              <% @total == 0 -> %>
                No features of the visible layers in view.
              <% true -> %>
                Showing {length(@rows)} of {@total} features in view. Click a row or a point to select it.
            <% end %>
          </p>

          <div class="table-scroll">
            <table id="feature-table" phx-hook="FeatureTable" class="table table-sm data-table">
              <thead>
                <tr>
                  <th>Id</th>
                  <th>Name</th>
                  <th>Category</th>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody id="feature-rows">
                <tr
                  :for={feature <- @rows}
                  id={"feature-#{feature.id}"}
                  data-feature-id={feature.id}
                  data-store-match="map.selectedId"
                  data-store-value={feature.id}
                  data-store-class="bg-primary/15 font-semibold"
                  class="hover:bg-base-200"
                >
                  <td>{feature.id}</td>
                  <td>{feature.name}</td>
                  <td>{feature.category}</td>
                  <td>{feature.value}</td>
                </tr>
                <tr :if={@total == 0} id="feature-rows-empty">
                  <td colspan="4" class="py-6 text-center text-base-content/65">
                    <%= if @visible == [] do %>
                      Turn a layer on to list its features.
                    <% else %>
                      Pan or zoom the map to bring features into view.
                    <% end %>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </Layouts.example>

      <Layouts.calls page={:map}>
        <.link navigate={~p"/map-client"}>Map (client table)</.link>
        computes the same table in the browser instead.
      </Layouts.calls>
    </Layouts.app>
    """
  end
end
