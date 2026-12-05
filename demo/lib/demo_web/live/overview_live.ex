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
    {:ok, assign(socket, page_title: "Overview", pages: DemoWeb.Pages.all())}
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:overview}>
      <Layouts.page_header title="live_slice demo">
        <p>
          live_slice is a small client-side store for Phoenix LiveView hooks: hooks on a page
          share state in the browser, and the LiveView hears only what it needs. Each page below
          shows one use of it, and says at the top what to try and what to watch.
        </p>
      </Layouts.page_header>

      <ul id="demo-pages" class="panel">
        <li
          :for={page <- @pages}
          class="panel-section grid gap-x-8 gap-y-2 sm:grid-cols-[13rem_minmax(0,1fr)]"
        >
          <div class="flex items-baseline justify-between gap-3 sm:block">
            <.link
              navigate={page.path}
              class="font-semibold text-primary underline-offset-4 hover:underline"
            >
              {page.title}
            </.link>
            <code class="block text-xs text-base-content/65 sm:mt-0.5">{page.path}</code>
          </div>
          <div class="space-y-2">
            <p class="max-w-prose text-sm leading-relaxed text-base-content/80">{page.summary}</p>
            <p class="flex flex-wrap gap-1.5">
              <code :for={name <- page.uses} class="api">{name}</code>
            </p>
          </div>
        </li>
      </ul>

      <section class="mt-8 grid gap-6 md:grid-cols-2">
        <div class="max-w-prose space-y-2 text-sm leading-relaxed text-base-content/80">
          <h2 class="text-base font-semibold text-base-content">Open a page twice</h2>
          <p>
            Tasks and Notes are shared by every open page. Open one in two windows side by side,
            or in a private window so that the two do not share the browser's storage, and watch
            the changes of one reach the other.
          </p>
        </div>
        <div class="max-w-prose space-y-2 text-sm leading-relaxed text-base-content/80">
          <h2 class="text-base font-semibold text-base-content">Open it with no server</h2>
          <p>
            Start the server with <code>DEMO_SERVICE_WORKER=1 mix phx.server</code>
            to register the service worker. After one visit, the map pages, Tasks, Notes and Logs
            open with the server stopped, and a banner at the top says that the page shows what
            this browser saved.
          </p>
        </div>
      </section>
    </Layouts.app>
    """
  end
end
