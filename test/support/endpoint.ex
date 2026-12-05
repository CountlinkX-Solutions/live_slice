defmodule LiveSlice.TestEndpoint do
  @moduledoc false
  # The smallest endpoint `Phoenix.LiveViewTest.live_isolated/3` needs:
  # a secret key base and a LiveView signing salt, configured in test_helper.exs.
  use Phoenix.Endpoint, otp_app: :live_slice
end
