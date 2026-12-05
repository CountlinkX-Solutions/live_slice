Logger.configure(level: :warning)

Application.put_env(:live_slice, LiveSlice.TestEndpoint,
  secret_key_base: String.duplicate("live_slice_test_secret_", 4),
  live_view: [signing_salt: "live_slice_test_salt"],
  server: false
)

{:ok, _} = LiveSlice.TestEndpoint.start_link()

# Collaborative keys of LiveSlice.TestLive.Notes and LimitedNotes.
{:ok, _} = LiveSlice.CRDT.start_link(name: LiveSlice.TestCRDT)

{:ok, _} =
  LiveSlice.CRDT.start_link(
    name: LiveSlice.LimitedCRDT,
    rate_limit: {3, 60_000},
    max_update_bytes: 100,
    max_document_bytes: 2_000
  )

ExUnit.start()
