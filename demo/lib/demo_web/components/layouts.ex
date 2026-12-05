defmodule DemoWeb.Layouts do
  @moduledoc """
  The layouts of the demo: the root layout (`layouts/root.html.heex`), the
  page layout with the navigation, the parts every demo page is made of (its
  introduction, the frame of the live example and the calls it uses), the
  flash messages and the theme switch.
  """
  use DemoWeb, :html

  # Embed all files in layouts/* within this module.
  # The default root.html.heex file contains the HTML
  # skeleton of your application, namely HTML headers
  # and other static content.
  embed_templates "layouts/*"

  @doc """
  Whether pages register the service worker (`:service_worker` in
  config/runtime.exs). The root layout passes it to app.js in a meta tag.
  """
  def service_worker?, do: Application.get_env(:demo, :service_worker, false)

  alias DemoWeb.Pages

  @guides_url "https://github.com/CountlinkX-Solutions/live_slice/tree/main/guides"
  @repository_url "https://github.com/CountlinkX-Solutions/live_slice"

  @doc "The version of live_slice the demo runs, from its application spec."
  def library_version, do: to_string(Application.spec(:live_slice, :vsn))

  @doc """
  Renders the layout of every page: the navigation and the page.

  The navigation (`DemoWeb.Pages.nav/0`) lists every page in labelled groups,
  the current one marked with `aria-current="page"`, under the name and the
  version of live_slice, with links to the guides and the repository and the
  theme switch at its foot. From the `lg` breakpoint it is a sidebar; below
  it the header is a bar whose Menu button opens the same navigation as a
  popover, which the browser closes on Escape and on a click outside, and
  app.js when one of its links is followed (`closeMenuOnNavigate`).

  Live navigation between the pages keeps the client stores created in
  app.js, so the links use `navigate`.

  ## Examples

      <Layouts.app flash={@flash} active={:tasks}>
        <h1>Content</h1>
      </Layouts.app>

  """
  attr :flash, :map, required: true, doc: "the map of flash messages"

  attr :active, :atom,
    default: nil,
    values: [nil | Pages.keys()],
    doc: "the page marked as the current one in the navigation"

  attr :wide, :boolean,
    default: false,
    doc: "lets the page use the whole width beside the navigation (the map and the logs)"

  attr :current_scope, :map,
    default: nil,
    doc: "the current [scope](https://phoenix.hexdocs.pm/scopes.html)"

  slot :inner_block, required: true

  def app(assigns) do
    assigns =
      assign(assigns,
        nav: Pages.nav(),
        version: library_version(),
        guides_url: @guides_url,
        repository_url: @repository_url
      )

    ~H"""
    <div class="site">
      <header class="site-header">
        <div class="site-brand">
          <.link navigate={~p"/overview"} class="site-name">live_slice</.link>
          <span id="site-version" class="site-version">v{@version}</span>
        </div>

        <button type="button" class="menu-button" popovertarget="site-menu">
          <.icon name="hero-bars-3-micro" class="size-4" /> Menu
        </button>

        <div id="site-menu" class="site-menu" popover>
          <%!-- Live navigation: the client stores outlive the page change. --%>
          <nav id="page-nav" aria-label="Demo pages" class="site-nav">
            <div :for={group <- @nav} class="nav-group">
              <h2 id={"nav-#{String.downcase(group.label)}"} class="nav-group-label">
                {group.label}
              </h2>
              <ul aria-labelledby={"nav-#{String.downcase(group.label)}"}>
                <li :for={page <- group.pages}>
                  <.link
                    navigate={page.path}
                    class="nav-link"
                    aria-current={@active == page.key && "page"}
                    phx-no-format
                  >{page.title}</.link>
                </li>
              </ul>
            </div>
          </nav>

          <div class="site-foot">
            <ul class="site-links">
              <li>
                <a href={@guides_url} class="site-link">
                  Guides <.icon name="hero-arrow-up-right-micro" class="size-3.5" />
                </a>
              </li>
              <li>
                <a href={@repository_url} class="site-link">
                  Repository <.icon name="hero-arrow-up-right-micro" class="size-3.5" />
                </a>
              </li>
            </ul>
            <.theme_toggle />
          </div>
        </div>

        <%!-- In the sidebar's free space above its foot from lg; below it, over
             the brand of the bar, clear of the Menu button. --%>
        <.flash_group flash={@flash} />
      </header>

      <main class={["doc", @wide && "doc-wide"]}>
        {render_slot(@inner_block)}
      </main>
    </div>
    """
  end

  @doc """
  The introduction of a page: its title and, unless the `lede` slot gives
  one, its summary as the lede (both from `DemoWeb.Pages` when `page` names
  one), then "Try it": the steps to follow, in order, and an optional note
  after them.
  """
  attr :page, :atom, default: nil, doc: "the key of the page in DemoWeb.Pages"
  attr :title, :string, default: nil, doc: "the title, when the page has no key"

  slot :lede, doc: "one or two sentences on what the page shows" do
    attr :id, :string
  end

  slot :step, doc: "one step to try, in order"
  slot :note, doc: "a short paragraph after the steps"

  def intro(assigns) do
    page = assigns.page && Pages.get!(assigns.page)

    assigns =
      assign(assigns,
        title: assigns.title || page.title,
        summary: page && page.summary
      )

    ~H"""
    <div class="doc-intro">
      <h1 class="doc-title">{@title}</h1>
      <p :for={lede <- @lede} id={lede[:id]} class="lede">{render_slot(lede)}</p>
      <p :if={@lede == []} class="lede">{@summary}</p>
      <section :if={@step != []} id="try-it" class="doc-section" aria-labelledby="try-it-heading">
        <h2 id="try-it-heading" class="doc-heading">Try it</h2>
        <ol class="try-steps">
          <li :for={step <- @step}>{render_slot(step)}</li>
        </ol>
        <p :for={note <- @note} class="doc-note">{render_slot(note)}</p>
      </section>
    </div>
    """
  end

  @doc """
  The frame of the live example, with a quiet header row labelled "Live
  example". Its parts are grid items placed by class (see app.css):
  `example-controls` in the header row, `example-notice` above the example,
  `example-main` for the example itself, `example-state` for the library's
  state (beside the example on a wide screen, under it on a narrow one) and
  `example-below` under the example. A hook element that holds parts of two
  areas (the controls and the state of Tasks and Notes) takes the class
  `contents`, so that its children are placed as parts of the frame.
  """
  attr :tall, :boolean,
    default: false,
    doc: "makes the example as tall as the viewport allows (the map and the logs)"

  attr :rest, :global
  slot :inner_block, required: true

  def example(assigns) do
    ~H"""
    <section class={["example", @tall && "example-tall"]} aria-labelledby="example-label" {@rest}>
      <p id="example-label" class="example-label">Live example</p>
      {render_slot(@inner_block)}
    </section>
    """
  end

  @doc """
  "In this example": the calls of live_slice the page uses, from
  `DemoWeb.Pages`, each with what it does there, and an optional note.
  """
  attr :page, :atom, required: true, doc: "the key of the page in DemoWeb.Pages"
  slot :inner_block, doc: "a note after the list"

  def calls(assigns) do
    assigns = assign(assigns, :uses, Pages.get!(assigns.page).uses)

    ~H"""
    <section id="calls" class="doc-section" aria-labelledby="calls-heading">
      <h2 id="calls-heading" class="doc-heading">In this example</h2>
      <dl class="calls">
        <div :for={{call, what} <- @uses} class="calls-row">
          <dt><code>{call}</code></dt>
          <dd>{what}</dd>
        </div>
      </dl>
      <p :if={@inner_block != []} class="doc-note">{render_slot(@inner_block)}</p>
    </section>
    """
  end

  @doc """
  Shows the flash group with standard titles and content.

  ## Examples

      <.flash_group flash={@flash} />
  """
  attr :flash, :map, required: true, doc: "the map of flash messages"
  attr :id, :string, default: "flash-group", doc: "the optional id of flash container"

  def flash_group(assigns) do
    ~H"""
    <div id={@id} class="flash-group" aria-live="polite">
      <.flash kind={:info} flash={@flash} />
      <.flash kind={:error} flash={@flash} />

      <.flash
        id="client-error"
        kind={:error}
        title="Disconnected from the server"
        phx-disconnected={
          show(".phx-client-error #client-error")
          |> JS.remove_attribute("hidden", to: ".phx-client-error #client-error")
        }
        phx-connected={hide("#client-error") |> JS.set_attribute({"hidden", ""})}
        hidden
      >
        Reconnecting
        <.icon name="hero-arrow-path-micro" class="ml-1 size-3.5 motion-safe:animate-spin" />
      </.flash>

      <.flash
        id="server-error"
        kind={:error}
        title="The server had an error"
        phx-disconnected={
          show(".phx-server-error #server-error")
          |> JS.remove_attribute("hidden", to: ".phx-server-error #server-error")
        }
        phx-connected={hide("#server-error") |> JS.set_attribute({"hidden", ""})}
        hidden
      >
        Reconnecting
        <.icon name="hero-arrow-path-micro" class="ml-1 size-3.5 motion-safe:animate-spin" />
      </.flash>
    </div>
    """
  end

  @doc """
  Provides dark vs light theme toggle based on themes defined in app.css.

  See <head> in root.html.heex which applies the theme before page load.
  """
  def theme_toggle(assigns) do
    ~H"""
    <div role="group" aria-label="Theme" class="theme-toggle">
      <div class="theme-toggle-thumb" />

      <button
        :for={
          {theme, icon, label} <- [
            {"system", "hero-computer-desktop-micro", "Use the system theme"},
            {"light", "hero-sun-micro", "Use the light theme"},
            {"dark", "hero-moon-micro", "Use the dark theme"}
          ]
        }
        type="button"
        class="theme-toggle-button"
        phx-click={JS.dispatch("phx:set-theme")}
        data-phx-theme={theme}
        aria-label={label}
        title={label}
      >
        <.icon name={icon} class="size-4" />
      </button>
    </div>
    """
  end
end
