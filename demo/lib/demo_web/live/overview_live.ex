defmodule DemoWeb.OverviewLive do
  @moduledoc """
  The index of the demo: what each page shows and which parts of live_slice
  it uses. It has no store of its own; it is a LiveView so that the links to
  the other pages, and back, stay live navigations that keep the client
  stores of app.js.
  """
  use DemoWeb, :live_view

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    {:ok, assign(socket, page_title: "Overview", groups: DemoWeb.Pages.groups())}
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:overview}>
      <Layouts.intro title="live_slice demo">
        <:lede>
          live_slice is a small client-side store for Phoenix LiveView hooks: hooks on a page
          share state in the browser, and the LiveView hears only what it needs. Each page below
          shows one use of it, and says at the top what to try and what to watch.
        </:lede>
      </Layouts.intro>

      <div id="demo-pages">
        <section
          :for={group <- @groups}
          class="doc-section"
          aria-labelledby={"pages-#{String.downcase(group.label)}"}
        >
          <h2 id={"pages-#{String.downcase(group.label)}"} class="doc-heading">{group.label}</h2>
          <ul class="index-list">
            <li :for={page <- group.pages} class="index-entry">
              <div class="index-name">
                <.link navigate={page.path} class="index-title">{page.title}</.link>
                <code class="index-path">{page.path}</code>
              </div>
              <div class="index-body">
                <p>{page.summary}</p>
                <p class="index-calls" phx-no-format>Uses <%= for {{call, _what}, index} <- Enum.with_index(page.uses) do %><%= if index > 0 do %>, <% end %><code>{call}</code><% end %></p>
              </div>
            </li>
          </ul>
        </section>
      </div>

      <section class="doc-section" aria-labelledby="twice-heading">
        <h2 id="twice-heading" class="doc-heading">Open a page twice</h2>
        <p class="prose-text">
          Tasks and Notes are shared by every open page. Open one in two windows side by side,
          or in a private window so that the two do not share the browser's storage, and watch
          the changes of one reach the other.
        </p>
      </section>

      <section class="doc-section" aria-labelledby="offline-heading">
        <h2 id="offline-heading" class="doc-heading">Open it with no server</h2>
        <p class="prose-text">
          Start the server with <code>DEMO_SERVICE_WORKER=1 mix phx.server</code>
          to register the service worker. After one visit, the map pages, Tasks, Notes and Logs
          open with the server stopped, and a banner at the top says that the page shows what
          this browser saved.
        </p>
      </section>
    </Layouts.app>
    """
  end
end
