defmodule DemoWeb.Router do
  use DemoWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {DemoWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
  end

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", DemoWeb do
    pipe_through :browser

    live "/overview", OverviewLive
    live "/", MapLive
    live "/map-client", MapClientLive
    live "/tasks", TasksLive
    live "/notes", NotesLive
    live "/maplibrex", PlacesLive
    live "/logs", LogsLive
  end

  scope "/api", DemoWeb do
    pipe_through :api

    get "/features", FeatureController, :index
    get "/logs", LogController, :index
  end

  # Binary tiles: no `accepts` plug, which only knows the JSON format.
  scope "/api", DemoWeb do
    get "/features/tile/:z/:x/:y", FeatureController, :tile
  end
end
