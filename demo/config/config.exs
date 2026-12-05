# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

config :demo,
  generators: [timestamp_type: :utc_datetime]

# Configure the endpoint
config :demo, DemoWeb.Endpoint,
  url: [host: "localhost"],
  adapter: Bandit.PhoenixAdapter,
  render_errors: [
    formats: [html: DemoWeb.ErrorHTML, json: DemoWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: Demo.PubSub,
  live_view: [signing_salt: "LyCTIDVi"]

# Configure LiveView
config :phoenix_live_view,
  # the attribute set on all root tags. Used for Phoenix.LiveView.ColocatedCSS.
  root_tag_attribute: "phx-r"

# Configure esbuild (the version is required)
config :esbuild,
  version: "0.25.4",
  # maplibre-gl locates its worker through import.meta.url, which the IIFE
  # bundle does not have, so the warning is silenced and app.js sets the
  # worker URL to the copy made by the maplibre_worker profile below.
  demo: [
    args:
      ~w(js/app.js --bundle --target=es2022 --outdir=../priv/static/assets/js --external:/fonts/* --external:/images/* --alias:@=. --log-override:empty-import-meta=silent --external:@deck.gl/*),
    cd: Path.expand("../assets", __DIR__),
    # assets/node_modules: the maplibrex bundle in deps/ imports maplibre-gl
    # from there (maplibrex README, "Register the hooks"). deck.gl is not
    # installed, hence --external:@deck.gl/* above.
    env: %{
      "NODE_PATH" => [
        Path.expand("../deps", __DIR__),
        Mix.Project.build_path(),
        Path.expand("../assets/node_modules", __DIR__)
      ]
    }
  ],
  # The service worker (js/sw.js, which imports live_slice/sw), bundled on
  # its own: a worker script cannot share app.js. LiveSlice.ServiceWorker
  # (endpoint.ex) serves it at /sw.js.
  service_worker: [
    args: ~w(js/sw.js --bundle --target=es2022 --outdir=../priv/static/assets/js),
    cd: Path.expand("../assets", __DIR__),
    env: %{
      "NODE_PATH" => [
        Path.expand("../deps", __DIR__),
        Mix.Project.build_path(),
        Path.expand("../assets/node_modules", __DIR__)
      ]
    }
  ],
  # Copies the maplibre-gl worker, unchanged, next to app.js.
  maplibre_worker: [
    args:
      ~w(node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs --loader:.mjs=copy --outdir=../priv/static/assets/js),
    cd: Path.expand("../assets", __DIR__),
    env: %{"NODE_PATH" => [Path.expand("../deps", __DIR__), Mix.Project.build_path()]}
  ]

# Configure tailwind (the version is required)
config :tailwind,
  version: "4.3.0",
  demo: [
    args: ~w(
      --input=assets/css/app.css
      --output=priv/static/assets/css/app.css
    ),
    cd: Path.expand("..", __DIR__),
    env: %{"NODE_PATH" => [Path.expand("../deps", __DIR__), Mix.Project.build_path()]}
  ]

# Configure Elixir's Logger
config :logger, :default_formatter,
  format: "$time $metadata[$level] $message\n",
  metadata: [:request_id]

# Use Jason for JSON parsing in Phoenix
config :phoenix, :json_library, Jason

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
