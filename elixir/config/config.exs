import Config

config :phoenix, :json_library, Jason

config :token_burners_elixir, TokenBurnersElixirWeb.Endpoint,
  adapter: Bandit.PhoenixAdapter,
  url: [host: "localhost"],
  render_errors: [
    formats: [html: TokenBurnersElixirWeb.ErrorHTML, json: TokenBurnersElixirWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: TokenBurnersElixir.PubSub,
  live_view: [signing_salt: "token_burners-live-view"],
  secret_key_base: String.duplicate("s", 64),
  check_origin: false,
  server: false

if config_env() == :test do
  config :token_burners_elixir,
    workflow_file_path: Path.expand("../test/fixtures/startup_workflow.md", __DIR__)
end
