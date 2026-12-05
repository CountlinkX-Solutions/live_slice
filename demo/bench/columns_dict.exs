# Measures what building LiveSlice.Columns costs for a dictionary column, as
# a tile endpoint builds one: 100,000 records whose `kind` takes 12 distinct
# values and whose `city` takes 2,000, next to integer columns. Prints the
# median of 7 runs after a warm-up, in milliseconds, per column type. No
# application is started.
#
#     mix run --no-start bench/columns_dict.exs

count = 100_000
kinds = for i <- 1..12, do: "kind-#{i}"
cities = for i <- 1..2_000, do: "City number #{i} (#{rem(i * 7, 97)})"

records =
  for i <- 1..count do
    %{
      id: i,
      kind: Enum.at(kinds, rem(i * 31, 12)),
      city: Enum.at(cities, rem(i * 17, 2_000)),
      level: rem(i, 1_000)
    }
  end

columns = %{
  kind: Enum.map(records, & &1.kind),
  city: Enum.map(records, & &1.city),
  level: Enum.map(records, & &1.level)
}

median = fn fun ->
  fun.()

  times =
    for _ <- 1..7 do
      {microseconds, _} = :timer.tc(fun)
      microseconds / 1000
    end

  times |> Enum.sort() |> Enum.at(3)
end

encode = fn schema -> fn -> IO.iodata_length(LiveSlice.Columns.encode(columns, schema)) end end

for {label, schema} <- [
      {"dict, 12 values", [kind: :dict]},
      {"dict, 2,000 values", [city: :dict]},
      {"utf8, same strings", [city: :utf8]},
      {"uint32", [level: :uint32]},
      {"uint16", [level: :uint16]}
    ] do
  try do
    bytes = IO.iodata_length(LiveSlice.Columns.encode(columns, schema))
    time = :io_lib.format("~.2f", [median.(encode.(schema))])
    IO.puts("#{String.pad_trailing(label, 22)} #{time} ms  #{bytes} bytes")
  rescue
    ArgumentError -> IO.puts("#{String.pad_trailing(label, 22)} not supported")
  end
end
