defmodule TokenBurnersElixir.LogFileTest do
  use ExUnit.Case, async: true

  alias TokenBurnersElixir.LogFile

  test "default_log_file/0 uses the current working directory" do
    assert LogFile.default_log_file() == Path.join(File.cwd!(), "log/token_burners.log")
  end

  test "default_log_file/1 builds the log path under a custom root" do
    assert LogFile.default_log_file("/tmp/token_burners-logs") == "/tmp/token_burners-logs/log/token_burners.log"
  end
end
