using System.Diagnostics;
using System.Text.Json;
using NAudio.CoreAudioApi;

internal static class InstallationExitChecks
{
  public static async Task Run(string executable, string scratch)
  {
    string root = Path.Combine(Path.GetFullPath(scratch), "audio-install-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    try
    {
      await CheckGuardEncoding(executable, root);
      await CheckBroadcastReturnRecovery(root, Start);
      await CheckSilentPlayer(root, Start);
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
        Endpoint = "fixture-route", Restoring = true, GuardPid = int.MaxValue, RoutingRestored = true,
      };
      File.WriteAllText(journal, JsonSerializer.Serialize(record));
      using (var recovery = Start("--recover-route", journal))
      {
        try
        {
          string? response = await recovery.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5));
          await ExpectExit(recovery);
          if (response != "restored" || File.Exists(journal))
            throw new Exception("A closed player with restored routing must clear its completed recovery immediately.");
        }
        finally { StopFixture(recovery); }
      }
      record.RoutingRestored = false;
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
      Console.WriteLine("Installation exit checks passed: read-only guards, bridge, completed/deferred recovery, restart and failed endpoint/forwarder restore.");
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

  internal static async Task CheckBroadcastReturnRecovery(string root, Func<string[], Process> start)
  {
    string routes = Path.Combine(root, "routes");
    Directory.CreateDirectory(routes);
    string journal = Path.Combine(routes, "broadcast-return.json");
    string contenderJournal = Path.Combine(routes, "broadcast-contender.json");
    var target = new BroadcastForwarding.Target("lira-missing-return-" + Guid.NewGuid().ToString("N"),
      "fixture-session", "fixture-instance", int.MaxValue, 1, "lira-missing-source-" + Guid.NewGuid().ToString("N"));
    var record = new RouteSession.RouteRecord {
      Executable = Path.Combine(root, "absent-broadcast-player.exe"), Previous = new string?[3],
      Endpoint = "fixture-route", RoutingRestored = true, BroadcastReturn = target,
      GuardPid = int.MaxValue, GuardStarted = 1,
    };
    File.WriteAllText(journal, JsonSerializer.Serialize(record));
    try
    {
      using (var recovery = start(["--recover-route", journal]))
      {
        try
        {
          await ExpectPending(recovery);
          string? originalDirectory = Environment.GetEnvironmentVariable("LIRA_AUDIO_DATA_DIR");
          try
          {
            Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", root);
            var state = RouteSession.ReadRecoveryState();
            if (!state.Pending || state.Deferred)
              throw new Exception("Unrestored Broadcast forwarding must block normal operation, not become safe deferred player recovery.");
          }
          finally { Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", originalDirectory); }
          RequestExit(recovery);
          await Task.Delay(1200);
          var retained = RouteSession.ReadRecord(journal);
          if (recovery.HasExited || retained.BroadcastReturn != target || retained.RecoveryError == null)
            throw new Exception("Installation must retain the forwarding restore guard and its durable session identity.");

          // The source lock must survive an installation signal even after its master mute was restored.
          var contenderRecord = new RouteSession.RouteRecord {
            Executable = Path.Combine(root, "another-absent-player.exe"), Previous = new string?[3],
            Endpoint = "another-fixture-route", RoutingRestored = true, BroadcastReturn = target,
            GuardPid = int.MaxValue, GuardStarted = 1,
          };
          File.WriteAllText(contenderJournal, JsonSerializer.Serialize(contenderRecord));
          using var contender = start(["--recover-route", contenderJournal]);
          try
          {
            await contender.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            if (contender.ExitCode == 0) throw new Exception("Another player acquired a source with unfinished Broadcast recovery.");
          }
          finally { StopFixture(contender); File.Delete(contenderJournal); }
        }
        finally { StopFixture(recovery); }
      }

      // These deliberately nonexistent endpoints never touched hardware, so ending this fixture is safe.
      using (var restarted = start(["--recover-route", journal]))
      {
        try
        {
          await ExpectPending(restarted);
          var retained = RouteSession.ReadRecord(journal);
          if (retained.BroadcastReturn != target || retained.GuardPid != restarted.Id)
            throw new Exception("A replacement recovery helper lost the pending Broadcast session identity.");
        }
        finally { StopFixture(restarted); }
      }
      record = RouteSession.ReadRecord(journal);
      record.BroadcastReturn = null; // Simulate the completed restore acknowledgement in this synthetic journal only.
      File.WriteAllText(journal, JsonSerializer.Serialize(record));
      using var completed = start(["--recover-route", journal]);
      try
      {
        string? response = await completed.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5));
        await ExpectExit(completed);
        if (response != "restored" || File.Exists(journal))
          throw new Exception("The completed forwarding recovery must release its durable journal.");
      }
      finally { StopFixture(completed); }
    }
    finally { File.Delete(contenderJournal); File.Delete(journal); }
  }

  static async Task CheckSilentPlayer(string root, Func<string[], Process> start)
  {
    using var devices = new MMDeviceEnumerator();
    if (devices.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active).Count == 0)
    {
      Console.WriteLine("Silent player checks skipped: no active render endpoint.");
      return;
    }
    using var endpoint = devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
    bool originalMute = endpoint.AudioEndpointVolume.Mute;
    float originalVolume = endpoint.AudioEndpointVolume.MasterVolumeLevelScalar;
    string?[] ReadRoutes()
    {
      using var policy = new AppAudioRoute();
      return Enumerable.Range(0, 3).Select(role => policy.Get(Environment.ProcessId, role)).ToArray();
    }
    string?[] originalRoutes = ReadRoutes();
    void CheckUnchanged()
    {
      if (!ReadRoutes().SequenceEqual(originalRoutes)
        || endpoint.AudioEndpointVolume.Mute != originalMute
        || endpoint.AudioEndpointVolume.MasterVolumeLevelScalar != originalVolume)
        throw new Exception("A read-only guard changed the fixture's route or the endpoint mute/volume.");
      string routes = Path.Combine(root, "routes");
      if (Directory.Exists(routes) && Directory.EnumerateFiles(routes).Any())
        throw new Exception("A read-only guard must not create recovery records.");
    }

    using var stopRender = new CancellationTokenSource();
    var renderReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    Task rendering = Task.Run(() => RenderSilence(endpoint.ID, renderReady, stopRender.Token));
    try
    {
      await renderReady.Task.WaitAsync(TimeSpan.FromSeconds(5));
      string[] active = AudioDevices.SessionEndpoints(Environment.ProcessId);
      if (active.Length != 1 || !string.Equals(active[0], endpoint.ID, StringComparison.OrdinalIgnoreCase))
        throw new Exception("The isolated silent fixture must be active on exactly its selected endpoint.");
      using (var guard = start(["--route-guard", Environment.ProcessId.ToString(), endpoint.ID, "--mixer-split"]))
      {
        try
        {
          string? response = await guard.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5));
          if (response != "ready") throw new Exception("The mixer-split guard did not accept the active silent fixture: " + response);
          CheckUnchanged();
          if (guard.HasExited) throw new Exception("The mixer-split guard exited before Stop.");
          guard.StandardInput.Close();
          await ExpectExit(guard);
          CheckUnchanged();
        }
        finally { StopFixture(guard); }
      }

      if (originalMute) Console.WriteLine("Unmuted-endpoint rejection skipped: the endpoint was already muted.");
      else
      {
        using var guard = start(["--route-guard", Environment.ProcessId.ToString(), endpoint.ID, "--already-muted"]);
        try
        {
          var stdout = guard.StandardOutput.ReadToEndAsync();
          var stderr = guard.StandardError.ReadToEndAsync();
          await guard.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
          if (guard.ExitCode == 0 || !(await stdout).StartsWith("error:", StringComparison.Ordinal)
            || string.IsNullOrWhiteSpace(await stderr))
            throw new Exception("The already-muted guard must reject an unmuted endpoint before taking ownership of audio settings.");
          CheckUnchanged();
        }
        finally { StopFixture(guard); }
      }

      // Capture only our silent fixture, then stop both streams with this process still alive.
      using var capture = new ProcessCapture();
      var received = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
      capture.Data += (_, _) => received.TrySetResult();
      await capture.Start(Environment.ProcessId);
      await received.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }
    finally
    {
      stopRender.Cancel();
      await rendering.WaitAsync(TimeSpan.FromSeconds(5));
    }
    if (AudioDevices.SessionEndpoints(Environment.ProcessId).Length != 0)
      throw new Exception("Stopping capture must release the endpoint for the next song without waiting for GC or process exit.");
    CheckUnchanged();
  }

  static void RenderSilence(string endpointId, TaskCompletionSource ready, CancellationToken cancellation)
  {
    try
    {
      using var devices = new MMDeviceEnumerator();
      using var endpoint = devices.GetDevice(endpointId);
      using var client = endpoint.AudioClient;
      client.Initialize(AudioClientShareMode.Shared, AudioClientStreamFlags.NoPersist,
        1000000, 0, client.MixFormat, Guid.NewGuid());
      var render = client.AudioRenderClient;
      void Fill()
      {
        int frames = client.BufferSize - client.CurrentPadding;
        if (frames <= 0) return;
        render.GetBuffer(frames);
        render.ReleaseBuffer(frames, AudioClientBufferFlags.Silent);
      }
      Fill();
      client.Start();
      try
      {
        ready.TrySetResult();
        while (!cancellation.WaitHandle.WaitOne(5)) Fill();
      }
      finally { client.Stop(); }
    }
    catch (Exception error) { ready.TrySetException(error); throw; }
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
