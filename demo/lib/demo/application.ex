defmodule Demo.Application do
  # See https://elixir.hexdocs.pm/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    Demo.Features.load()

    children = [
      DemoWeb.Telemetry,
      {DNSCluster, query: Application.get_env(:demo, :dns_cluster_query) || :ignore},
      {Phoenix.PubSub, name: Demo.PubSub},
      # The task list of the /tasks page, shared by every LiveView process.
      Demo.Tasks,
      # The collaborative documents of the /notes page, kept in memory: a
      # restart loses them (and forgets deletes) until a client that still
      # has the note sends it back.
      {LiveSlice.CRDT, name: Demo.CRDT},
      # Start to serve requests, typically the last entry
      DemoWeb.Endpoint
    ]

    # See https://elixir.hexdocs.pm/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Demo.Supervisor]
    Supervisor.start_link(children, opts)
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    DemoWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
