defmodule DemoWeb.DocPagesTest do
  # Every demo page has the same anatomy: the title, a lede, the steps to
  # try, the live example in its frame, and the library calls it uses.
  use DemoWeb.ConnCase, async: true

  import Phoenix.LiveViewTest

  defp query(doc, selector), do: LazyHTML.query(doc, selector)

  defp texts(doc, selector),
    do: doc |> query(selector) |> Enum.map(&String.trim(LazyHTML.text(&1)))

  for %{path: path} <- DemoWeb.Pages.all() do
    test "#{path} has a title, a lede, numbered steps, one live example and the calls it uses", %{
      conn: conn
    } do
      page = Enum.find(DemoWeb.Pages.all(), &(&1.path == unquote(path)))
      {:ok, _view, html} = live(conn, page.path)
      doc = LazyHTML.from_document(html)

      assert texts(doc, "main h1") == [page.title]
      assert [lede] = texts(doc, "main .lede")
      assert lede != ""
      assert doc |> query("#try-it ol > li") |> Enum.count() >= 2
      assert doc |> query("main .example") |> Enum.count() == 1
      assert texts(doc, "main .example .example-label") == ["Live example"]

      assert texts(doc, "#calls dt") == Enum.map(page.uses, &elem(&1, 0))
      assert Enum.all?(texts(doc, "#calls dd"), &(&1 != ""))
    end
  end
end
