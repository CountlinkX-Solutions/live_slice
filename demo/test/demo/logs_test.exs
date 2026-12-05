defmodule Demo.LogsTest do
  use ExUnit.Case, async: true

  alias Demo.Logs

  test "50,000 entries in pages of 500" do
    assert Logs.total() == 50_000
    assert Logs.page_size() == 500
  end

  test "an entry is a pure function of its index" do
    assert Logs.entry(1234) == Logs.entry(1234)

    assert %{id: 1235, at: at, level: level, service: service, message: message} =
             Logs.entry(1234)

    assert {:ok, _datetime, 0} = DateTime.from_iso8601(at)
    assert level in Logs.levels()
    assert is_binary(service) and is_binary(message)
  end

  test "entries are in time order" do
    times = Enum.map(0..99, &(Logs.entry(&1).at |> DateTime.from_iso8601() |> elem(1)))

    assert times == Enum.sort(times, DateTime)
  end

  test "page/1 returns the entries of a page, and :error for one that does not exist" do
    assert {:ok, entries} = Logs.page(2)
    assert Enum.map(entries, & &1.id) == Enum.to_list(1001..1500)
    assert {:ok, [_ | _]} = Logs.page(99)
    assert Logs.page(100) == :error
    assert Logs.page(-1) == :error
  end
end
