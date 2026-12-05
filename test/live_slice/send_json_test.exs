defmodule LiveSlice.SendJsonTest do
  use ExUnit.Case, async: true

  import Plug.Conn
  import Plug.Test

  test "answers the JSON with an ETag, and 304 without a body when the client holds it" do
    conn = LiveSlice.send_json(conn(:get, "/tasks.json"), %{"items" => [1, 2]})
    assert conn.status == 200
    assert Jason.decode!(conn.resp_body) == %{"items" => [1, 2]}
    assert [etag] = get_resp_header(conn, "etag")
    assert etag =~ ~r/^W\/"[0-9a-f]+"$/
    assert get_resp_header(conn, "content-type") == ["application/json; charset=utf-8"]

    again =
      conn(:get, "/tasks.json")
      |> put_req_header("if-none-match", etag)
      |> LiveSlice.send_json(%{"items" => [1, 2]})

    assert again.status == 304
    assert again.resp_body == ""
    assert get_resp_header(again, "etag") == [etag]

    changed =
      conn(:get, "/tasks.json")
      |> put_req_header("if-none-match", etag)
      |> LiveSlice.send_json(%{"items" => [1, 2, 3]})

    assert changed.status == 200
  end

  test "a version names the ETag without encoding the data, which is built only when sent" do
    conn =
      conn(:get, "/tasks.json")
      |> put_req_header("if-none-match", ~s(W/"v42", W/"other"))
      |> LiveSlice.send_json(fn -> raise "not built" end, version: 42)

    assert conn.status == 304

    fresh = LiveSlice.send_json(conn(:get, "/tasks.json"), fn -> [1] end, version: 43)
    assert fresh.status == 200
    assert get_resp_header(fresh, "etag") == [~s(W/"v43")]
    assert Jason.decode!(fresh.resp_body) == [1]
  end
end

defmodule LiveSlice.SendJsonTagsTest do
  # Entity tags and If-None-Match as RFC 9110 defines them.
  use ExUnit.Case, async: true

  import Plug.Conn
  import Plug.Test

  defp answer(if_none_match, data, opts \\ []) do
    conn = conn(:get, "/tasks.json")
    conn = if if_none_match, do: put_req_header(conn, "if-none-match", if_none_match), else: conn
    conn = LiveSlice.send_json(conn, data, opts)
    {conn.status, List.first(get_resp_header(conn, "etag"))}
  end

  test "versions with a comma, a quote or a space make a valid tag that matches itself" do
    for version <- ["a,b", ~s(a"b), "a b", "é", "a\nb"] do
      {200, tag} = answer(nil, [1], version: version)
      assert tag =~ ~r/\AW\/"[\x21\x23-\x7e]+"\z/, "#{inspect(version)} gave #{tag}"
      assert {304, ^tag} = answer(tag, [1], version: version)
      assert {304, ^tag} = answer(~s(W/"other", #{tag}), [1], version: version)
      assert {200, _} = answer(tag, [1], version: version <> "x")
    end

    # Distinct versions keep distinct tags.
    tags = for v <- ["a,b", "a", "b", ~s(a"b), "ab"], do: elem(answer(nil, [1], version: v), 1)
    assert length(Enum.uniq(tags)) == 5
  end

  test "If-None-Match: * matches any current representation" do
    assert {304, _} = answer("*", %{"a" => 1})
    assert {304, _} = answer("*", [1], version: 3)
  end

  test "comparison is weak: the strong form of the same tag matches too" do
    {200, tag} = answer(nil, %{"a" => 1})
    assert {304, _} = answer(String.trim_leading(tag, "W/"), %{"a" => 1})
    assert {304, _} = answer(~s(  "x" ,  #{tag} ), %{"a" => 1})
  end

  test "a DateTime, NaiveDateTime or Date version, as the docs suggest for updated_at" do
    at = ~U[2026-01-01 10:00:00.123456Z]
    {200, tag} = answer(nil, [1], version: at)
    assert {304, ^tag} = answer(tag, [1], version: at)
    assert {200, _} = answer(tag, [1], version: DateTime.add(at, 1, :microsecond))
    assert {200, _} = answer(nil, [1], version: ~N[2026-01-01 10:00:00])
    assert {200, _} = answer(nil, [1], version: ~D[2026-01-01])
  end

  test "an unsupported version or data raise a clear ArgumentError" do
    for version <- [1.5, nil, :v, "", %{}] do
      assert_raise ArgumentError, ~r/:version/, fn -> answer(nil, [1], version: version) end
    end

    assert_raise ArgumentError, ~r/zero-arity function/, fn -> answer(nil, &Enum.count/1) end
  end
end
