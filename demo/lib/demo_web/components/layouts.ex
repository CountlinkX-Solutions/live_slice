defmodule DemoWeb.Layouts do
  @moduledoc """
  The layouts of the demo: the root layout (`layouts/root.html.heex`), the
  page layout with the header and its navigation, the heading of a page,
  the flash messages and the theme switch.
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

  @doc """
  Renders the layout of every page: a header with the demo's name, links
  to every page (the current one marked with `aria-current="page"`) and the
  theme switch, then the page.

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
    doc: "the page marked as the current one in the header"

  attr :current_scope, :map,
    default: nil,
    doc: "the current [scope](https://phoenix.hexdocs.pm/scopes.html)"

  slot :inner_block, required: true

  def app(assigns) do
    pages = [
      {"/overview", "Overview", :overview} | Enum.map(Pages.all(), &{&1.path, &1.title, &1.key})
    ]

    assigns = assign(assigns, :pages, pages)

    ~H"""
    <header class="border-b border-base-300 bg-base-100">
      <div class="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-1 px-4 pt-3 sm:flex-nowrap sm:px-6 sm:py-3 lg:px-8">
        <.link navigate={~p"/overview"} class="flex items-baseline gap-1.5 whitespace-nowrap">
          <span class="text-[0.9375rem] font-semibold tracking-tight">live_slice</span>
          <span class="text-sm text-base-content/65">demo</span>
        </.link>
        <%!-- Live navigation: the client stores outlive the page change. --%>
        <nav
          id="page-nav"
          aria-label="Demo pages"
          class="order-last -mx-4 w-[calc(100%+2rem)] overflow-x-auto px-3 py-2 sm:order-none sm:mx-0 sm:w-auto sm:flex-1 sm:p-0"
        >
          <ul class="flex gap-0.5">
            <li :for={{path, label, key} <- @pages}>
              <.link
                navigate={path}
                class="nav-link"
                aria-current={@active == key && "page"}
                phx-no-format
              >{label}</.link>
            </li>
          </ul>
        </nav>
        <div class="ml-auto flex-none">
          <.theme_toggle />
        </div>
      </div>
    </header>

    <main class="mx-auto max-w-7xl px-4 pt-6 pb-16 sm:px-6 sm:pt-8 lg:px-8">
      {render_slot(@inner_block)}
    </main>

    <.flash_group flash={@flash} />
    """
  end

  @doc """
  The heading of a page: its title, what to try and what to watch (the
  inner block, one or two short paragraphs), and the parts of live_slice
  the page uses, from `DemoWeb.Pages` when `page` names one.
  """
  attr :page, :atom, default: nil, doc: "the key of the page in DemoWeb.Pages"
  attr :title, :string, default: nil, doc: "the title, when the page has no key"
  slot :inner_block, required: true

  def page_header(assigns) do
    page = if assigns.page, do: Pages.get!(assigns.page), else: %{title: nil, uses: []}
    assigns = assign(assigns, title: assigns.title || page.title, uses: page.uses)

    ~H"""
    <div class="mb-6 max-w-3xl">
      <h1 class="text-xl font-semibold tracking-tight text-balance">{@title}</h1>
      <div class="mt-2 space-y-2 text-[0.9375rem] leading-relaxed text-base-content/80 text-pretty">
        {render_slot(@inner_block)}
      </div>
      <p :if={@uses != []} class="mt-3 flex flex-wrap items-center gap-1.5 text-sm">
        <span class="mr-1 text-base-content/65">Uses</span>
        <code :for={name <- @uses} class="api">{name}</code>
      </p>
    </div>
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
    <div id={@id} aria-live="polite">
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
        Reconnecting <.icon name="hero-arrow-path" class="ml-1 size-3 motion-safe:animate-spin" />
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
        Reconnecting <.icon name="hero-arrow-path" class="ml-1 size-3 motion-safe:animate-spin" />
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
    <div
      role="group"
      aria-label="Theme"
      class="relative flex flex-row items-center rounded-full border border-base-300 bg-base-200 p-0.5"
    >
      <div class="absolute inset-y-0.5 left-0.5 w-[calc((100%-0.25rem)/3)] rounded-full border border-base-300 bg-base-100 [[data-theme=light]_&]:left-[calc(0.125rem+(100%-0.25rem)/3)] [[data-theme=dark]_&]:left-[calc(0.125rem+2*(100%-0.25rem)/3)] [[data-theme-source=system]_&]:!left-0.5 transition-[left] duration-200 motion-reduce:transition-none" />

      <button
        :for={
          {theme, icon, label} <- [
            {"system", "hero-computer-desktop-micro", "Use the system theme"},
            {"light", "hero-sun-micro", "Use the light theme"},
            {"dark", "hero-moon-micro", "Use the dark theme"}
          ]
        }
        type="button"
        class="relative flex cursor-pointer rounded-full p-1.5 text-base-content/65 hover:text-base-content"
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
