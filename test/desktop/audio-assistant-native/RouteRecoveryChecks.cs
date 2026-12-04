using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;

internal static class RouteRecoveryChecks
{
  public static async Task Run(string scratch)
  {
    string root = Path.Combine(Path.GetFullPath(scratch), "audio-recovery-" + Guid.NewGuid().ToString("N"));
    string accountA = Path.Combine(root, "account-workspaces", new string('a', 64), "data", "audio-assistant");
    string accountB = Path.Combine(root, "account-workspaces", new string('b', 64), "data", "audio-assistant");
    string deviceAudio = Path.Combine(root, "audio-assistant");
    string? previousData = Environment.GetEnvironmentVariable("LIRA_AUDIO_DATA_DIR");
    string? previousDevice = Environment.GetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR");
    var journals = new List<string>();
    var guards = new Dictionary<int, Process>();
    Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", accountB);
    Environment.SetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR", root);
    try
    {
      foreach (string audio in new[] { deviceAudio, accountA, accountB })
      {
        Directory.CreateDirectory(Path.Combine(audio, "routes"));
        string journal = Path.Combine(audio, "routes", "legacy.json");
        // The released v6.3.7 component used PascalCase, including all three nullable roles.
        // Do not serialize the current RouteRecord type to manufacture compatibility fixtures.
        File.WriteAllText(journal, LegacyRecord(Path.Combine(audio, "absent-player-" + Guid.NewGuid().ToString("N") + ".exe")));
        journals.Add(journal);
      }
      string staging = Path.Combine(root, "account-workspaces", ".legacy-import-v1-" + new string('c', 64),
        "output", "audio-assistant", "routes");
      Directory.CreateDirectory(staging);
      File.WriteAllText(Path.Combine(staging, "ignored.json"), "{");
      if (RouteRecoveryPaths.DirectoryPath != Path.Combine(deviceAudio, "routes")
        || !RouteRecoveryPaths.Records().ToHashSet().SetEquals(journals)
        || RouteRecoveryPaths.Records().Count() != journals.Count)
        throw new Exception("Recovery must discover device and published account journals once, excluding migration copies.");
      if (RouteSession.ReadRecoveryState() != (true, false))
        throw new Exception("An orphaned legacy record must be visible before a guard resumes it.");

      string legacy = journals[0];
      string original = File.ReadAllText(legacy);
      using var current = Process.GetCurrentProcess();
      var active = RouteSession.ReadRecord(legacy);
      active.GuardPid = current.Id;
      active.GuardStarted = current.StartTime.ToUniversalTime().Ticks;
      active.Restoring = false;
      File.WriteAllText(legacy, JsonSerializer.Serialize(active));
      string activeBytes = File.ReadAllText(legacy);
      if (Recover().Length != 1 || RouteSession.ReadRecoveryState() != (true, false)
        || File.ReadAllText(legacy) != activeBytes)
        throw new Exception("An active guard must retain its journal and prevent a false recovery success across accounts.");
      File.WriteAllText(legacy, original);

      if (Recover().Length != 0 || RouteSession.ReadRecoveryState() != (true, true))
        throw new Exception("Released legacy journals must resume safe deferred recovery from the current account.");
      int owner = RouteSession.ReadRecord(legacy).GuardPid;
      if (Recover().Length != 0 || RouteSession.ReadRecord(legacy).GuardPid != owner)
        throw new Exception("Repeated recovery must reuse the live guard.");
      using (var duplicate = Start(legacy))
      {
        if (await duplicate.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)) != "pending")
          throw new Exception("A duplicate recovery caller must acknowledge the existing guard.");
        await duplicate.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        if (duplicate.ExitCode != 0 || RouteSession.ReadRecord(legacy).GuardPid != owner)
          throw new Exception("A duplicate recovery caller changed journal ownership.");
      }

      // The same player can have an older orphan in another released workspace.
      // The device-wide executable mutex must prevent two restoration loops.
      string duplicatePath = Path.Combine(accountA, "routes", "duplicate.json");
      File.WriteAllText(duplicatePath, original);
      journals.Add(duplicatePath);
      if (Recover().Length != 1 || RouteSession.ReadRecord(duplicatePath).GuardPid != int.MaxValue
        || RouteSession.ReadRecord(legacy).GuardPid != owner)
        throw new Exception("A duplicate legacy journal must wait for the player's existing recovery owner.");

      foreach (var guard in guards.Values) await Stop(guard);
      // Simulate already-restored Windows state without ever opening a device or route policy.
      foreach (string journal in journals)
      {
        var record = RouteSession.ReadRecord(journal);
        if (record.Previous.Length != 3 || record.Previous[1] != "previous-output"
          || record.Endpoint != "legacy-isolation-output" || record.MutedEndpoint != null)
          throw new Exception("Recovery discarded released undo information.");
        record.RoutingRestored = true;
        File.WriteAllText(journal, JsonSerializer.Serialize(record));
      }
      if (Recover().Length != 0 || Recover().Length != 0 || RouteSession.ReadRecoveryState() != (false, false)
        || journals.Any(File.Exists))
        throw new Exception("Completed legacy journals must be removed idempotently from their original locations.");

      CheckUnreadableWorkspace(root);
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR", null);
      if (RouteRecoveryPaths.DirectoryPath != Path.Combine(accountB, "routes"))
        throw new Exception("Standalone callers without a device root must retain the legacy directory contract.");
      Console.WriteLine("Route recovery checks passed: released JSON, device/account discovery, active guards, duplicate ownership and completion.");
    }
    finally
    {
      CaptureGuards();
      foreach (var guard in guards.Values)
      {
        try { await Stop(guard); }
        finally { guard.Dispose(); }
      }
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", previousData);
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR", previousDevice);
      if (Path.GetDirectoryName(root) != Path.GetFullPath(scratch)) throw new Exception("Unsafe fixture cleanup path.");
      Directory.Delete(root, true);
    }

    string[] Recover()
    {
      try { return RouteSession.RecoverPending(); }
      finally { CaptureGuards(); }
    }

    void CaptureGuards()
    {
      foreach (string journal in journals.Where(File.Exists))
      {
        var record = RouteSession.ReadRecord(journal);
        if (record.GuardPid == Environment.ProcessId || guards.ContainsKey(record.GuardPid)) continue;
        try
        {
          var process = Process.GetProcessById(record.GuardPid);
          if (process.StartTime.ToUniversalTime().Ticks == record.GuardStarted) guards.Add(process.Id, process);
          else process.Dispose();
        }
        catch (ArgumentException) { }
      }
    }
  }

  static void CheckUnreadableWorkspace(string root)
  {
    var blocked = new DirectoryInfo(Path.Combine(root, "account-workspaces", new string('a', 64), "data", "audio-assistant", "routes"));
    string readable = Path.Combine(root, "account-workspaces", new string('c', 64), "data", "audio-assistant", "routes");
    Directory.CreateDirectory(readable);
    string journal = Path.Combine(readable, "completed.json");
    File.WriteAllText(journal, LegacyRecord(Path.Combine(root, "absent-readable-player.exe")).Replace("\"RoutingRestored\":false", "\"RoutingRestored\":true"));
    byte[] originalAcl = blocked.GetAccessControl().GetSecurityDescriptorBinaryForm();
    var denied = blocked.GetAccessControl();
    denied.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User!, FileSystemRights.ListDirectory, AccessControlType.Deny));
    try
    {
      blocked.SetAccessControl(denied);
      var errors = RouteSession.RecoverPending();
      if (errors.Length == 0 || File.Exists(journal) || RouteSession.ReadRecoveryState() != (true, false))
        throw new Exception("An unreadable account must report incomplete recovery while other accounts still finish.");
      try
      {
        RouteRecoveryPaths.Records().ToArray();
        throw new Exception("Strict discovery must not authorize takeover when a workspace cannot be inspected.");
      }
      catch (UnauthorizedAccessException) { }
    }
    finally
    {
      var restored = new DirectorySecurity();
      restored.SetSecurityDescriptorBinaryForm(originalAcl, AccessControlSections.Access);
      blocked.SetAccessControl(restored);
    }
    if (RouteSession.RecoverPending().Length != 0 || RouteSession.ReadRecoveryState() != (false, false))
      throw new Exception("Recovery errors must clear only after the unreadable workspace becomes accessible.");
    Console.WriteLine("Unreadable workspace reported; readable recovery completed and strict takeover remained blocked.");
  }

  static string LegacyRecord(string executable) => $$"""
    {"Pid":2147483646,"Started":638000000000000000,"Executable":{{JsonSerializer.Serialize(executable)}},
    "GuardPid":2147483647,"GuardStarted":0,"Restoring":true,"RecoveryError":null,
    "Endpoint":"legacy-isolation-output","Previous":[null,"previous-output",null],
    "MutedEndpoint":null,"PreviousMute":false,"RoutingRestored":false}
    """;

  static Process Start(string journal)
  {
    var info = new ProcessStartInfo(Environment.ProcessPath!) {
      UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
    };
    info.ArgumentList.Add("--recover-route");
    info.ArgumentList.Add(journal);
    return Process.Start(info) ?? throw new Exception("Failed to start synthetic recovery.");
  }

  static async Task Stop(Process process)
  {
    if (process.HasExited) return;
    try
    {
      using var signal = EventWaitHandle.OpenExisting($"Local\\LiraAudioAssistant-Install-{process.Id}");
      signal.Set();
      await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
    }
    finally
    {
      if (!process.HasExited) { process.Kill(); process.WaitForExit(); }
    }
  }
}
