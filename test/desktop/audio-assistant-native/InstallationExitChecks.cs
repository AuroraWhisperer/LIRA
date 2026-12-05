using System.Diagnostics;
using System.Text.Json;

internal static class InstallationExitChecks
{
  public static async Task Run(string executable, string scratch)
  {
    string root = Path.Combine(Path.GetFullPath(scratch), "audio-install-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    try
    {
      await CheckGuardEncoding(executable, root);
      using (var bridge = Start("--bridge"))
      {
        try
        {
          string? ready = await bridge.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
          if (ready == null || !ready.Contains("\"ready\":true")) throw new Exception("Bridge did not become ready.");
          RequestExit(bridge);
          await ExpectExit(bridge);
        }
        finally { StopFixture(bridge); }
      }

      Directory.CreateDirectory(Path.Combine(root, "routes"));
      string journal = Path.Combine(root, "routes", "deferred.json");
      var record = new RouteSession.RouteRecord {
        Executable = Path.Combine(root, "absent-player.exe"), Previous = new string?[] { null, "original", null },
        Endpoint = "fixture-route", Restoring = true, GuardPid = int.MaxValue,
      };
      File.WriteAllText(journal, JsonSerializer.Serialize(record));
      // Two successive versions can take ownership without losing the undo data.
      for (int attempt = 0; attempt < 2; attempt++)
      {
        using var recovery = Start("--recover-route", journal);
        try
        {
          await ExpectPending(recovery);
          using (var bridge = Start("--bridge"))
          {
            try
            {
              string? snapshot = await bridge.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
              using var message = JsonDocument.Parse(snapshot ?? throw new Exception("Missing bridge state."));
              var state = message.RootElement.GetProperty("state");
              if (!state.GetProperty("pendingRecovery").GetBoolean() || !state.GetProperty("recoveryDeferred").GetBoolean())
                throw new Exception("A closed player must allow safe background recovery without reopening it.");
              RequestExit(bridge);
              await ExpectExit(bridge);
              if (!File.Exists(journal) || recovery.HasExited)
                throw new Exception("Closing the UI must retain the deferred journal and its recovery guard.");
            }
            finally { StopFixture(bridge); }
          }
          RequestExit(recovery);
          await ExpectExit(recovery);
          var retained = RouteSession.ReadRecord(journal);
          if (retained.GuardPid != recovery.Id || !retained.Restoring || retained.RoutingRestored
            || retained.MutedEndpoint != null || retained.Executable != record.Executable
            || !retained.Previous.SequenceEqual(record.Previous) || retained.Endpoint != record.Endpoint)
            throw new Exception("Installation lost deferred player recovery information.");
        }
        finally { StopFixture(recovery); }
      }

      // An invalid synthetic device cannot mutate real hardware. Its failed restore
      // must keep the helper alive even after an installer requests exit.
      record.MutedEndpoint = "lira-missing-test-device-" + Guid.NewGuid().ToString("N");
      File.WriteAllText(journal, JsonSerializer.Serialize(record));
      using (var recovery = Start("--recover-route", journal))
      {
        try
        {
          await ExpectPending(recovery);
          RequestExit(recovery);
          await Task.Delay(1200);
          var retained = RouteSession.ReadRecord(journal);
          if (recovery.HasExited || retained.MutedEndpoint != record.MutedEndpoint || retained.RecoveryError == null)
            throw new Exception("Installation must wait until endpoint restoration is safe.");
        }
        finally { StopFixture(recovery); }
      }
      Console.WriteLine("Installation exit checks passed: bridge, deferred recovery, restart and failed endpoint restore.");
    }
    finally
    {
      if (Path.GetDirectoryName(root) != Path.GetFullPath(scratch)) throw new Exception("Unsafe fixture cleanup path.");
      Directory.Delete(root, true);
    }

    Process Start(params string[] args)
    {
      var info = new ProcessStartInfo(executable) {
        UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
      };
      info.Environment["LIRA_AUDIO_DATA_DIR"] = root;
      foreach (string arg in args) info.ArgumentList.Add(arg);
      return RouteSession.StartHelper(info) ?? throw new Exception("Failed to start isolated audio helper.");
    }
  }

  static async Task CheckGuardEncoding(string executable, string root)
  {
    string routes = Path.Combine(root, "routes");
    Directory.CreateDirectory(routes);
    string journal = Path.Combine(routes, "blocked-encoding.json");
    string endpoint = "lira-encoding-fixture-" + Guid.NewGuid().ToString("N");
    File.WriteAllText(journal, JsonSerializer.Serialize(new RouteSession.RouteRecord { MutedEndpoint = endpoint }));
    try
    {
      var info = new ProcessStartInfo(executable) {
        UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
      };
      info.Environment["LIRA_AUDIO_DATA_DIR"] = root;
      info.ArgumentList.Add("--route-guard"); info.ArgumentList.Add(Environment.ProcessId.ToString()); info.ArgumentList.Add(endpoint);
      // The synthetic pending record rejects this guard before any audio-device or route access.
      using var guard = RouteSession.StartHelper(info) ?? throw new Exception("Failed to start encoding fixture.");
      try
      {
        var stdout = guard.StandardOutput.ReadToEndAsync();
        var stderr = guard.StandardError.ReadToEndAsync();
        await guard.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        string output = (await stdout).Trim(), error = (await stderr).Trim();
        if (guard.ExitCode == 0 || !error.Contains("原声通道") || !error.Contains("恢复") || output != "error:" + error)
          throw new Exception("UTF-8 guard failures must preserve the Chinese reason on both pipes: " + output);
      }
      finally { StopFixture(guard); }
    }
    finally { File.Delete(journal); }
  }

  static void RequestExit(Process process)
  {
    using var signal = EventWaitHandle.OpenExisting($"Local\\LiraAudioAssistant-Install-{process.Id}");
    signal.Set();
  }

  static async Task ExpectPending(Process process)
  {
    string? response = await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
    if (response != "pending")
      throw new Exception($"Expected deferred recovery, received: {response ?? await process.StandardError.ReadToEndAsync()}");
  }

  static async Task ExpectExit(Process process)
  {
    await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
    if (process.ExitCode != 0) throw new Exception(await process.StandardError.ReadToEndAsync());
  }

  static void StopFixture(Process process)
  {
    if (process.HasExited) return;
    process.Kill();
    process.WaitForExit();
  }
}
