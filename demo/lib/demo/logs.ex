defmodule Demo.Logs do
  @moduledoc """
  50,000 synthetic log entries for the paged list of the /logs page.

  Nothing is stored: an entry is a pure function of its index (a fixed start
  time plus seven seconds per entry, and a level, service and message picked
  by hashing the index), so every boot and every node serves the same pages.
  """

  @total 50_000
  @page_size 500
  @start ~U[2026-11-01 00:00:00Z]
  @levels ~w(debug info info info warning error)
  @services ~w(api billing auth search mailer scheduler)
  @messages [
    "request served",
    "cache miss, loading from the database",
    "retrying after a timeout",
    "user signed in",
    "job finished",
    "slow query",
    "connection reset by peer",
    "payload validated"
  ]

  @type entry :: %{
          id: pos_integer(),
          at: String.t(),
          level: String.t(),
          service: String.t(),
          message: String.t()
        }

  @doc "How many entries there are."
  def total, do: @total

  @doc "How many entries a page holds."
  def page_size, do: @page_size

  @doc "The distinct levels an entry can have."
  def levels, do: Enum.uniq(@levels)

  @doc "The entry at `index` (from 0); its id is `index + 1`."
  @spec entry(non_neg_integer()) :: entry()
  def entry(index) do
    %{
      id: index + 1,
      at: @start |> DateTime.add(index * 7, :second) |> DateTime.to_iso8601(),
      level: pick(@levels, {index, :level}),
      service: pick(@services, {index, :service}),
      message:
        "#{pick(@messages, {index, :message})} (#{rem(:erlang.phash2({index, :ms}), 900) + 5} ms)"
    }
  end

  @doc "The entries of page `n` (from 0), or `:error` when there is no such page."
  @spec page(integer()) :: {:ok, [entry()]} | :error
  def page(n) when is_integer(n) and n >= 0 and n * @page_size < @total do
    first = n * @page_size
    last = min(first + @page_size, @total) - 1
    {:ok, Enum.map(first..last, &entry/1)}
  end

  def page(_n), do: :error

  defp pick(list, term), do: Enum.at(list, :erlang.phash2(term, length(list)))
end
