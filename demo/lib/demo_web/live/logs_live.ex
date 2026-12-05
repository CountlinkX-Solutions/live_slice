defmodule DemoWeb.LogsLive do
  @moduledoc """
  A long server-side list (`Demo.Logs`, 50,000 entries) browsed in the
  browser without sending it through the LiveView channel.

  The template renders an empty scroll container under `phx-update="ignore"`
  with what the `LogList` hook needs: the total, the page size and the URL of
  the pages. The hook (`assets/js/logs_hooks.js`) loads the pages that the
  visible rows touch with the chunk loader of `live_slice/data` and
  `pageChunks`, and renders only the rows in view.
  """
  use DemoWeb, :live_view

  alias Demo.Logs

  @impl Phoenix.LiveView
  def mount(_params, _session, socket) do
    {:ok, assign(socket, page_title: "Logs", total: Logs.total(), page_size: Logs.page_size())}
  end

  # 50000 as "50,000".
  defp format_count(count) do
    count
    |> Integer.to_string()
    |> String.reverse()
    |> String.replace(~r/(\d{3})(?=\d)/, "\\1,")
    |> String.reverse()
  end

  @impl Phoenix.LiveView
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} active={:logs} wide>
      <Layouts.intro page={:logs}>
        <:lede>
          {format_count(@total)} synthetic entries, fetched over HTTP in pages of {@page_size} as
          you scroll; only the rows in view are in the page, and nothing goes through the
          LiveView channel.
        </:lede>
        <:step>Scroll fast, or drag the scrollbar far down.</:step>
        <:step>Watch the line above the list count the pages loaded and fetched.</:step>
      </Layouts.intro>

      <Layouts.example tall>
        <%!-- Written by the LogList hook. --%>
        <p id="log-status" phx-update="ignore" class="example-controls example-status"></p>
        <div
          id="log-list"
          phx-hook="LogList"
          phx-update="ignore"
          data-total={@total}
          data-page-size={@page_size}
          data-url={~p"/api/logs"}
          tabindex="0"
          aria-label="Log entries"
          class="example-main log-list"
        >
        </div>
      </Layouts.example>

      <Layouts.calls page={:logs} />
    </Layouts.app>
    """
  end
end
