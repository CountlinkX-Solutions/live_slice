defmodule DemoWeb.PagesTest do
  use ExUnit.Case, async: true

  alias DemoWeb.Pages

  defp keys(group), do: Enum.map(group.pages, & &1.key)

  test "the navigation groups the pages, the overview first on its own" do
    assert Enum.map(Pages.nav(), &{&1.label, keys(&1)}) == [
             {"Start", [:overview]},
             {"Maps", [:map, :map_client, :maplibrex]},
             {"State", [:tasks, :notes]},
             {"Data", [:logs]}
           ]
  end

  test "the groups of the pages are the navigation without the overview" do
    assert Pages.groups() == tl(Pages.nav())
  end

  test "every page is in one group, in the order of all/0 and keys/0" do
    in_groups = Enum.flat_map(Pages.groups(), &keys/1)

    assert in_groups == Enum.map(Pages.all(), & &1.key)
    assert [:overview | in_groups] == Pages.keys()
  end

  test "every page but the overview names the calls it uses, each with what it does there" do
    for page <- Pages.all() do
      assert page.uses != [], "#{page.key} names no call"

      for use <- page.uses do
        assert {call, what} = use
        assert String.trim(call) != "" and String.trim(what) != "", "#{page.key}: #{inspect(use)}"
      end
    end
  end
end
