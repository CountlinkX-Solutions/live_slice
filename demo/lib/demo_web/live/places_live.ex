defmodule DemoWeb.PlacesLive do
  @moduledoc """
  A map rendered by the maplibrex components, sharing a client-side store
  with a server-rendered table.

  `<.map>` and `<.geojson_layer>` come from maplibrex (Hex). The places reach
  the map through the layer's `data` assign. The store `map:places-map` is
  created by the `PlacesMap` hook (see `assets/js/places_hooks.js`), which
  binds it to the map with `live_slice/maplibre`: the viewport goes to the
  store and, mirrored, to this LiveView, which renders the rows in view; the
  selection and the hover stay in the browser and mark the features with
  feature state on the layer's own source, `places-layer-source`.

  The mirrored camera is never rendered back into `<.map>`: its `center` and
  `zoom` stay the ones it opened with, so the map is never moved by its own
  report. The components push no events: from maplibrex 0.4.0 a component
  pushes only the events its `events` attribute names, and this LiveView
  handles none of theirs (the hook listens on the MapLibre map itself).
  """
  use DemoWeb, :live_view
  use LiveSlice, store: "map:places-map", mirror: [viewport: [debounce: 300]]

  import MaplibreX.Components, only: [map: 1, geojson_layer: 1]

  alias Demo.Features
  alias Demo.Places

  @max_rows 25

  # The colour of each kind of place, in the layer's paint and its key.
  @kinds [{"cafe", "#b45309"}, {"museum", "#7c3aed"}, {"park", "#16a34a"}]

  @selected ["boolean", ["feature-state", "selected"], false]
  @hovered ["boolean", ["feature-state", "hover"], false]
  @paint %{
    "circle-color" =>
      ["match", ["get", "kind"]] ++ Enum.flat_map(@kinds, &Tuple.to_list/1) ++ ["#6b7280"],
    "circle-radius" => [
      "case",
      @selected,
      9,
      @hovered,
      7,
      ["interpolate", ["linear"], ["get", "score"], 0, 3, 99, 6]
    ],
    "circle-stroke-color" => "#111827",
    "circle-stroke-width" => ["case", @selected, 2.5, @hovered, 1.5, 0.5]
  }

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    places = Places.all()

    {:ok,
     assign(socket,
       page_title: "maplibrex",
       kinds: @kinds,
       places: places,
       round: 0,
       data: Places.to_geojson(places, 0),
       paint: @paint,
       bbox: nil,
       rows: [],
       total: nil
     )}
  end

  @impl LiveSlice
  def handle_store(:viewport, %{"bounds" => bounds}, socket) do
    case Features.normalize_bbox(bounds) do
      {:ok, bbox} -> {:noreply, socket |> assign(bbox: bbox) |> assign_rows()}
      :error -> {:noreply, socket}
    end
  end

  def handle_store(:viewport, _value, socket), do: {:noreply, socket}

  @impl Phoenix.LiveView
  def handle_event("rescore", _params, socket) do
    round = socket.assigns.round + 1

    {:noreply,
     socket
     |> assign(round: round, data: Places.to_geojson(socket.assigns.places, round))
     |> assign_rows()}
  end

  defp assign_rows(%{assigns: %{bbox: nil}} = socket), do: socket

  defp assign_rows(socket) do
    inside = Places.in_bbox(socket.assigns.places, socket.assigns.bbox)
    assign(socket, rows: Enum.take(inside, @max_rows), total: length(inside))
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:maplibrex} wide>
      <%!-- Before the bridge: LiveView mounts hooks in document order, and this
           hook creates the store the bridge mounts on. --%>
      <div id="places-binding" phx-hook="PlacesMap" hidden></div>
      <LiveSlice.bridge id="places-store" module={__MODULE__} />

      <Layouts.intro page={:maplibrex}>
        <:step>
          Click a row or a point to select a place: the browser store marks it on the map with
          feature state, and nothing is sent to the server.
        </:step>
        <:step>Pan the map: it sends the viewport once the map stops, and the table follows.</:step>
        <:step>
          Press <strong>Re-score places</strong>: the layer's data changes on the server, and the
          selection stays on the map.
        </:step>
      </Layouts.intro>

      <Layouts.example tall>
        <div class="example-controls">
          <button id="rescore" type="button" phx-click="rescore" class="btn btn-sm btn-line">
            Re-score places
          </button>
        </div>

        <div class="example-main example-map">
          <.map
            id="places-map"
            style="https://demotiles.maplibre.org/style.json"
            center={[3.0, 44.0]}
            zoom={4}
            class="h-full w-full"
          />
          <.geojson_layer
            id="places-layer"
            map_id="places-map"
            type="circle"
            data={@data}
            paint={@paint}
          />
        </div>

        <aside class="example-state" aria-label="Places">
          <section class="state-section">
            <h3 class="state-heading">Kinds</h3>
            <ul class="layer-list">
              <li :for={{kind, color} <- @kinds} class="layer-toggle">
                <span class="swatch" style={"background-color: #{color}"}></span>
                {kind}
              </li>
            </ul>
            <p class="text-muted">A larger point has a higher score.</p>
          </section>
        </aside>

        <section class="example-below" aria-label="Places in view">
          <p id="place-summary" class="example-caption">
            <%= if @total do %>
              Showing {length(@rows)} of {@total} places in view. Click a row to select it.
            <% else %>
              Waiting for the map viewport.
            <% end %>
          </p>

          <div class="table-scroll">
            <table id="place-table" phx-hook="PlacesTable" class="table table-sm data-table">
              <thead>
                <tr>
                  <th>Id</th>
                  <th>Name</th>
                  <th>Kind</th>
                  <th>Score</th>
                </tr>
              </thead>
              <tbody id="place-rows">
                <tr
                  :for={place <- @rows}
                  id={"place-#{place.id}"}
                  data-place-id={place.id}
                  data-store-match="map:places-map.selectedId"
                  data-store-value={place.id}
                  data-store-class="bg-primary/15 font-semibold"
                  class="hover:bg-base-200"
                >
                  <td>{place.id}</td>
                  <td>{place.name}</td>
                  <td>{place.kind}</td>
                  <td class="score">{Places.score(place, @round)}</td>
                </tr>
                <tr :if={@total == 0} id="place-rows-empty">
                  <td colspan="4" class="py-6 text-center text-base-content/65">
                    Pan or zoom the map to bring places into view.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </Layouts.example>

      <Layouts.calls page={:maplibrex} />
    </Layouts.app>
    """
  end
end
