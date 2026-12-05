using System.Text.Json;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;

internal static class NativeChecks
{
  static async Task Main(string[] args)
  {
    if (args is ["--kugou-player"])
    {
      await KugouPlayerChecks.Run();
      return;
    }
    if (args is ["--state-frames"] or ["--state-frames", _])
    {
      await StateFrameChecks.Run(args.ElementAtOrDefault(1));
      return;
    }
    if (args is ["--synthetic-streams"])
    {
      await SyntheticStreamChecks.Run("tmp");
      CheckOutputVolume();
      Console.WriteLine(JsonSerializer.Serialize(CheckBypassAndPitch()));
      return;
    }
    PlaybackPcmChecks.Run();
    if (args is ["--playback-pcm"]) return;
    await StateFrameChecks.Run();
    await SyntheticStreamChecks.Run(args[1]);
    CheckWindowsCompatibility();
    await InstallationExitChecks.Run(args[0], args[1]);
    await CheckIdleSession(args[1]);
    await CheckSeparationFailure(args[1]);
    await DeviceInputChecks.Run(args[1]);
    // Construction verifies the packaged model hash and runs a warm-up inference.
    using (var model = new StemModel())
    {
      float[] ProcessTrack()
      {
        var tone = new SignalGenerator(48000, 2) { Frequency = 440, Gain = 0.25, Type = SignalGeneratorType.Sin };
        using var dsp = new DspSource(tone) { StrengthPercent = -100, OutputVolume = 1 };
        dsp.PrepareSeparation(model);
        var samples = new float[16384];
        if (dsp.Read(samples, 0, samples.Length) != samples.Length || samples.All(value => value == 0))
          throw new Exception("No separated audio.");
        return samples;
      }
      if (!ProcessTrack().SequenceEqual(ProcessTrack())) throw new Exception("The previous track affected the reused model.");
      Console.WriteLine("Two independent tracks produced identical audio with one verified model.");
    }
    CheckOutputVolume();
    Console.WriteLine(JsonSerializer.Serialize(CheckBypassAndPitch()));
    var current = new SongIdentity("first", "test", "", 1);
    var players = new List<string>();
    var monitor = await SongMonitor.Start(_ => Task.FromResult<SongIdentity?>(current),
      () => throw new Exception("Media session already supplied the song"), () => players, CancellationToken.None);
    if (await monitor.HasChanged() || monitor.HasPlayerChanged()) throw new Exception("Unchanged song must remain active");
    current = current with { Title = "second" };
    if (!await monitor.HasChanged()) throw new Exception("Song change must be detected");
    players.Add("another-player");
    if (!monitor.HasPlayerChanged() || monitor.HasPlayerChanged()) throw new Exception("Only a newly playing source should interrupt");
    Console.WriteLine("DSP and song lifecycle checks passed");
    if (!SongMonitor.MatchesApp("com.aurorawhisperer.lira", "LIRA") || SongMonitor.MatchesApp("other.app", "LIRA"))
      throw new Exception("LIRA must use the desktop's existing media-session identity");
    await CheckNetEaseWindowSong();
    await KugouPlayerChecks.Run();
    CheckAutomaticPlayerOutput();
  }
  static async Task CheckNetEaseWindowSong()
  {
    string title = "first";
    uint trayPid = 41;
    List<PlayerWindow> Windows() => [new(41, title, "OrpheusBrowserHost", 100), new(trayPid, title, "icon", 0)];
    Task<SongIdentity?> UnavailableMedia(CancellationToken _) => throw new TimeoutException();
    var monitor = await SongMonitor.Start(UnavailableMedia, () => SongMonitor.SelectWindowSong(Windows()),
      Array.Empty<string>, CancellationToken.None);
    if (await monitor.HasChanged()) throw new Exception("A stable title-only NetEase track must stay active.");
    title = "second";
    if (!await monitor.HasChanged()) throw new Exception("Changing the title-only track must end processing.");
    trayPid = 42;
    if (SongMonitor.SelectWindowSong(Windows()) != null) throw new Exception("Another process cannot confirm a song.");
    trayPid = 41;
    title = "网易云音乐";
    if (SongMonitor.SelectWindowSong(Windows()) != null) throw new Exception("The idle caption cannot identify a song.");
  }

  static void CheckAutomaticPlayerOutput()
  {
    var paused = new AudioApp(41, "QQMusic", "", false, "", "", false);
    var quiet = new AudioApp(42, "cloudmusic", "", false, "", "speakers", true) { ActiveEndpoints = ["speakers"] };
    if (AudioSession.AutoApp([paused, quiet], null) != quiet)
      throw new Exception("A quiet NetEase stream must be selected ahead of an inactive QQ session.");
    var speakers = new PlayerEndpoint("speakers", "Speakers", true, false, true);
    var headphones = new PlayerEndpoint("headphones", "Headphones", false, false, false);
    var cable = new PlayerEndpoint("cable", "CABLE Input (VB-Audio Virtual Cable)", false, false, false);
    PlayerRoute? Pair(PlayerEndpoint[] endpoints, string isolation = "", string output = "", bool asio = false)
      => PlayerAudioRouting.Select(endpoints, speakers.Id, isolation, output, asio);
    void Reject(PlayerEndpoint[] endpoints, string isolation = "", string output = "", bool asio = false)
    {
      try { Pair(endpoints, isolation, output, asio); }
      catch (InvalidOperationException) { return; }
      throw new Exception("An unavailable or ambiguous pair was accepted.");
    }

    if (Pair([speakers, headphones, cable]) != new PlayerRoute(cable.Id, speakers.Id)
      || Pair([speakers, headphones, cable with { OtherActive = true }]) != new PlayerRoute(headphones.Id, speakers.Id)
      || Pair([speakers, headphones, cable with { SystemDefault = true }]) != new PlayerRoute(headphones.Id, speakers.Id))
      throw new Exception("Follow the original speakers, prefer an idle cable and protect occupied or default endpoints.");
    var idle = speakers with { PlayerActive = false };
    if (Pair([idle, cable with { PlayerActive = true }, headphones]) != new PlayerRoute(cable.Id, speakers.Id)
      || Pair([idle, headphones with { PlayerActive = true }]) != new PlayerRoute(headphones.Id, speakers.Id))
      throw new Exception("A separate output must still work when the player already occupies the only safe isolation endpoint.");
    var liveOutput = idle with { Name = "Analog Out 1/2 (2- ROUTIST RS)", OtherActive = true };
    var spareOutput = headphones with { Name = "Analog Out 3/4 (2- ROUTIST RS)" };
    var virtualBus = new PlayerEndpoint("virtual", "Virtual Out 1/2 (2- ROUTIST RS)", true, false, false);
    if (Pair([liveOutput, spareOutput, virtualBus]) != new PlayerRoute(virtualBus.Id, liveOutput.Id))
      throw new Exception("Keep an already playing mixer bus in place and send the accompaniment to the live output.");
    if (Pair([liveOutput, spareOutput, virtualBus with { OtherActive = true }]) != new PlayerRoute(spareOutput.Id, virtualBus.Id))
      throw new Exception("A shared mixer bus must remain the final output; never mute its other sessions.");
    var shared = virtualBus with { OtherActive = true };
    if (Pair([liveOutput, shared], PlayerAudioRouting.MixerSplit) != new PlayerRoute(shared.Id, liveOutput.Id, PlayerRouteMode.MixerSplit)
      || Pair([liveOutput, shared with { Muted = true }]) != new PlayerRoute(shared.Id, liveOutput.Id, PlayerRouteMode.AlreadyMuted))
      throw new Exception("A live mix can use a separately mixed or already-muted original without taking over its endpoint.");
    Reject([liveOutput, shared], virtualBus.Id, liveOutput.Id);
    Reject([liveOutput, shared], PlayerAudioRouting.MixerSplit, shared.Id);
    Reject([liveOutput with { PlayerActive = true }, shared], PlayerAudioRouting.MixerSplit);
    if (Pair([speakers, headphones, cable], "HEADPHONES", cable.Id) != new PlayerRoute(headphones.Id, cable.Id)
      || Pair([speakers, cable], "", "driver|2", asio: true) != new PlayerRoute(cable.Id, "driver|2"))
      throw new Exception("Explicit selections must be honored, including an ASIO output with a dedicated cable.");
    if (Pair([speakers, headphones with { PlayerActive = true }]) != new PlayerRoute(headphones.Id, speakers.Id)
      || Pair([idle, headphones]) != null)
      throw new Exception("Use the active default among simultaneous streams and wait for a paused player's output.");
    Reject([speakers]);
    Reject([speakers, cable with { OtherActive = true }]);
    Reject([speakers, headphones], "disconnected");
    Reject([speakers, headphones], headphones.Id, "HEADPHONES");
    Reject([speakers, headphones], "", "driver|2", asio: true);
    Reject([idle, headphones with { PlayerActive = true }, cable with { PlayerActive = true }]);
  }

  static void CheckWindowsCompatibility()
  {
    foreach (int build in new[] { 19041, 19044, 19045, 20348, 22000, 26100 })
      if (!ProcessCapture.SupportsWindowsVersion(new Version(10, 0, build)))
        throw new Exception($"Process capture must allow Windows build {build}.");
    foreach (var version in new[] { new Version(6, 3, 9600), new Version(10, 0, 18363), new Version(10, 0, 19040) })
      if (ProcessCapture.SupportsWindowsVersion(version))
        throw new Exception($"Process capture must reject Windows {version} before changing audio routes.");
    Console.WriteLine("Windows compatibility checks passed: Windows 10 2004+, Windows 11 and older version rejection.");
  }

  sealed class BrokenOutput(ManualResetEventSlim stopping) : IWavePlayer
  {
    public WaveFormat OutputWaveFormat => WaveFormat.CreateIeeeFloatWaveFormat(48000, 2);
    public PlaybackState PlaybackState => PlaybackState.Playing;
    public float Volume { get; set; }
    public event EventHandler<StoppedEventArgs> PlaybackStopped { add {} remove {} }
    public void Init(IWaveProvider source) {}
    public void Play() {}
    public void Pause() {}
    public void Stop() {}
    public void Dispose() { stopping.Set(); throw new IOException("fixture output shutdown"); }
  }

  sealed class WaitingInput(ManualResetEventSlim entered, ManualResetEventSlim release) : ISampleProvider
  {
    public WaveFormat WaveFormat => WaveFormat.CreateIeeeFloatWaveFormat(48000, 2);
    public int Read(float[] buffer, int offset, int count)
    {
      entered.Set();
      if (!release.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException();
      Array.Clear(buffer, offset, count);
      return count;
    }
  }

  static async Task CheckSeparationFailure(string scratch)
  {
    string root = Path.Combine(Path.GetFullPath(scratch), "audio-model-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    string? previousDirectory = Environment.GetEnvironmentVariable("LIRA_AUDIO_DATA_DIR");
    try
    {
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", root);
      using var entered = new ManualResetEventSlim();
      using var release = new ManualResetEventSlim();
      using var stopping = new ManualResetEventSlim();
      using var session = new AudioSession(action => action());
      void Configure(object value) => session.Configure(JsonSerializer.SerializeToElement(value));
      Configure(new { source = "file", strength = 0 });
      var dsp = new DspSource(new WaitingInput(entered, release));
      var engine = System.Runtime.CompilerServices.RuntimeHelpers.GetUninitializedObject(typeof(AudioEngine));
      const System.Reflection.BindingFlags fields = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
      typeof(AudioEngine).GetField("dsp", fields)!.SetValue(engine, dsp);
      typeof(AudioEngine).GetField("output", fields)!.SetValue(engine, new BrokenOutput(stopping));
      typeof(AudioSession).GetField("engine", fields)!.SetValue(session, engine);
      using (File.Open(Path.Combine(AppContext.BaseDirectory, "vendor", "lira.onnx"), FileMode.Open, FileAccess.Read, FileShare.None))
      {
        try { Configure(new { strength = 70, volume = 180 }); throw new Exception("Locked model was accepted"); }
        catch (IOException) {}
        Configure(new { volume = 33, semitones = 2 });
        var saved = AssistantSettings.Load(Path.Combine(root, "settings.json"));
        if (saved.Strength != 0 || saved.Volume != 33 || dsp.StrengthPercent != 0 || dsp.Semitones != 2) throw new Exception("Failed separation changed controls");
      }
      Configure(new { strength = 70 });
      var samples = new float[2048];
      var callback = Task.Run(() => dsp.Read(samples, 0, samples.Length));
      try
      {
        if (!entered.Wait(TimeSpan.FromSeconds(10))) throw new TimeoutException("DSP did not start");
        var shutdown = Task.Run(session.Dispose);
        if (!stopping.Wait(TimeSpan.FromSeconds(10)) || shutdown.IsCompleted) throw new Exception("Model shutdown crossed the active DSP callback");
        release.Set();
        if (await callback != samples.Length) throw new Exception("Active DSP callback did not drain");
        await shutdown;
        if (dsp.Read(samples, 0, samples.Length) != 0) throw new Exception("Late output callback reached the closed DSP");
      }
      finally { release.Set(); }
      Console.WriteLine("Locked model rejected, volume and pitch saved, model retry succeeded, throwing output drained active DSP and late read returned zero.");
    }
    finally { Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", previousDirectory); Directory.Delete(root, true); }
  }

  static async Task CheckIdleSession(string scratch)
  {
    string root = Path.Combine(Path.GetFullPath(scratch), "audio-idle-" + Guid.NewGuid().ToString("N"));
    string? previousDirectory = Environment.GetEnvironmentVariable("LIRA_AUDIO_DATA_DIR");
    Directory.CreateDirectory(root);
    Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", root);
    try
    {
      using var session = new AudioSession(action => action());
      int changes = 0;
      session.Changed += () => changes++;
      for (int i = 0; i < 16; i++) await session.Tick();
      if (changes != 0) throw new Exception("An idle session must not publish periodic snapshots.");
      session.Refresh();
      if (JsonSerializer.SerializeToElement(session.Snapshot()).GetProperty("status").GetString() != "音乐来源和设备已刷新。")
        throw new Exception("Explicit inventory refresh must remain available while idle.");

      session.Configure(JsonSerializer.SerializeToElement(new { cableId = "previous-device" }));
      session.Configure(JsonSerializer.SerializeToElement(new { cableId = PlayerAudioRouting.MixerSplit }));
      var saved = AssistantSettings.Load(Path.Combine(root, "settings.json"));
      if (!saved.MixerSplit || saved.CableId != "previous-device")
        throw new Exception("Remember the external mix without replacing the saved Windows endpoint with a mode name.");
      session.Configure(JsonSerializer.SerializeToElement(new { cableId = "" }));
      if (AssistantSettings.Load(Path.Combine(root, "settings.json")).MixerSplit)
        throw new Exception("Selecting automatic isolation must clear the external mix choice.");

      // An unreadable synthetic journal exercises retries without touching device routing.
      string routes = Path.Combine(root, "routes");
      Directory.CreateDirectory(routes);
      string journal = Path.Combine(routes, "invalid-test-record.json");
      File.WriteAllText(journal, "{");
      session.Recover();
      if (!JsonSerializer.SerializeToElement(session.Snapshot()).GetProperty("pendingRecovery").GetBoolean())
        throw new Exception("The synthetic journal must require recovery.");
      for (int i = 0; i < 20; i++) await session.Tick();
      if (changes != 0) throw new Exception("Unchanged recovery errors must not be broadcast repeatedly.");
      File.Delete(journal);
      for (int i = 0; i < 10; i++) await session.Tick();
      if (changes != 1 || JsonSerializer.SerializeToElement(session.Snapshot()).GetProperty("pendingRecovery").GetBoolean())
        throw new Exception("Recovery completion must still publish its new state.");
      for (int i = 0; i < 20; i++) await session.Tick();
      if (changes != 1) throw new Exception("A recovered idle session must return to silence.");

      using var guard = System.Diagnostics.Process.GetCurrentProcess();
      var deferred = new RouteSession.RouteRecord {
        Executable = Path.Combine(root, "closed-player.exe"), Previous = new string?[] { null, null, null },
        Endpoint = "test-route", Restoring = true, GuardPid = guard.Id,
        GuardStarted = guard.StartTime.ToUniversalTime().Ticks,
      };
      File.WriteAllText(journal, JsonSerializer.Serialize(deferred));
      session.Recover();
      CheckRecovery(true, true);
      session.Stop();
      CheckRecovery(true, true);
      int deferredChanges = changes;
      for (int i = 0; i < 20; i++) await session.Tick();
      if (changes != deferredChanges) throw new Exception("Safe deferred recovery must not keep changing its status.");

      deferred.GuardStarted--;
      File.WriteAllText(journal, JsonSerializer.Serialize(deferred));
      if (RouteSession.ReadRecoveryState() != (true, false))
        throw new Exception("A lost or replaced recovery guard must not be reported as safe background work.");
      deferred.GuardStarted++;

      // These records are synthetic: no real device, player or mute is changed.
      foreach (string state in new[] { "muted", "error", "active", "invalid" })
      {
        deferred.MutedEndpoint = state == "muted" ? "test-muted-endpoint" : null;
        deferred.RecoveryError = state == "error" ? "原声恢复未完成：test failure" : null;
        deferred.Restoring = state != "active";
        deferred.Previous = state == "invalid" ? Array.Empty<string?>() : new string?[3];
        File.WriteAllText(journal, JsonSerializer.Serialize(deferred));
        await session.Tick();
        session.Recover();
        CheckRecovery(true, false);
      }
      File.Delete(journal);
      for (int i = 0; i < 10; i++) await session.Tick();
      CheckRecovery(false, false);
      session.Stop();
      CheckRecovery(false, false);
      Console.WriteLine("Idle session checks passed: no periodic snapshots, explicit refresh, recovery deduplication and completion.");

      void CheckRecovery(bool pending, bool waiting)
      {
        var snapshot = JsonSerializer.SerializeToElement(session.Snapshot());
        if (snapshot.GetProperty("pendingRecovery").GetBoolean() != pending
          || snapshot.GetProperty("recoveryDeferred").GetBoolean() != waiting)
          throw new Exception($"Incorrect recovery state: pending={pending}, deferred={waiting}.");
      }
    }
    finally
    {
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", previousDirectory);
      if (Path.GetDirectoryName(root) != Path.GetFullPath(scratch)) throw new Exception("Unsafe fixture cleanup path.");
      Directory.Delete(root, true);
    }
  }

  static void CheckOutputVolume()
  {
    foreach (var (gain, volume) in new[] { (0.25, 0f), (0.25, 1f), (0.25, 2f), (0.75, 2f) })
    {
      var tone = new SignalGenerator(48000, 2) { Frequency = 440, Gain = gain, Type = SignalGeneratorType.Sin };
      var reference = new SignalGenerator(48000, 2) { Frequency = 440, Gain = gain, Type = SignalGeneratorType.Sin };
      using var dsp = new DspSource(tone) { Original = true, OutputVolume = volume };
      float[] actual = new float[2048], expected = new float[2048];
      int count = dsp.Read(actual, 0, actual.Length);
      if (count != actual.Length) throw new Exception("Volume check did not receive the expected sample count.");
      reference.Read(expected, 0, count);
      for (int i = 0; i < count; i++)
        if (actual[i] != Math.Clamp(expected[i] * volume, -1f, 1f))
          throw new Exception($"Output volume or clipping regression: gain {gain}, volume {volume}.");
    }
    Console.WriteLine("Output volume checks passed: mute, unity gain, 200% amplification and clipping.");
  }
  static object CheckBypassAndPitch()
  {
    var results = new List<object>();
    foreach (var mode in new[] { ("original", -100, 12, true, 50), ("zero", 0, 0, false, 100),
      ("down", 0, -12, false, 100), ("up", 0, 12, false, 100), ("slow", 0, 0, false, 50),
      ("fast", 0, 0, false, 200), ("fast-up", 0, 12, false, 200), ("slow-down", 0, -12, false, 50) })
    {
      var tone = new SignalGenerator(48000, 2) { Frequency = 440, Gain = 0.2, Type = SignalGeneratorType.Sin };
      var reference = new SignalGenerator(48000, 2) { Frequency = 440, Gain = 0.2, Type = SignalGeneratorType.Sin };
      using var dsp = new DspSource(tone.Take(TimeSpan.FromSeconds(4))) {
        StrengthPercent = mode.Item2, Semitones = mode.Item3, Original = mode.Item4, SpeedPercent = mode.Item5, OutputVolume = 1,
      };
      // WaveOut requests 50 ms of stereo PCM per device buffer at 48 kHz.
      bool waveOutSlow = mode.Item1 == "slow";
      float[] buffer = new float[waveOutSlow ? 2400 * 2 : 2048], expected = new float[buffer.Length];
      int previousRead = buffer.Length;
      int total = 0, crossings = 0, count;
      float previous = 0;
      double maximumDifference = 0;
      while ((count = dsp.Read(buffer, 0, buffer.Length)) > 0)
      {
        if (waveOutSlow && previousRead < buffer.Length)
          throw new Exception($"Half-speed WaveOut read {previousRead / 2} of 2400 frames, then returned another {count / 2} frames.");
        previousRead = count;
        reference.Read(expected, 0, count);
        for (int i = 0; i < count; i++)
        {
          if (!float.IsFinite(buffer[i])) throw new Exception("Bypass/pitch output is not finite.");
          maximumDifference = Math.Max(maximumDifference, Math.Abs(buffer[i] - expected[i]));
          if (i % 2 != 0) continue;
          int frame = (total + i) / 2;
          if (frame >= 24000 && frame < 72000 && previous <= 0 && buffer[i] > 0) crossings++;
          previous = buffer[i];
        }
        total += count;
      }
      double expectedHz = mode.Item4 ? 440 : 440 * Math.Pow(2, mode.Item3 / 12d);
      int expectedFrames = (int)(48000 * 4 / (mode.Item4 ? 1 : mode.Item5 / 100d));
      if (Math.Abs(crossings - expectedHz) > 3 || total != expectedFrames * 2)
        throw new Exception($"DSP pitch/duration regression: {mode.Item1}, {crossings} Hz, {total / 2}/{expectedFrames} frames");
      bool bypass = mode.Item1 is "original" or "zero";
      if (bypass && maximumDifference != 0) throw new Exception("Disabled effects must preserve every sample.");
      results.Add(new { mode = mode.Item1, frequency = crossings, frames = total / 2, expectedFrames, exactBypass = bypass ? maximumDifference == 0 : (bool?)null });
    }
    // Returning to zero must retain queued music instead of clearing the pitch engine.
    var changingTone = new SignalGenerator(48000, 2) { Frequency = 440, Gain = 0.2, Type = SignalGeneratorType.Sin };
    using var changing = new DspSource(changingTone.Take(TimeSpan.FromSeconds(8))) { OutputVolume = 1 };
    float[] scratch = new float[2048];
    int totalFrames = 0, read;
    while ((read = changing.Read(scratch, 0, scratch.Length)) > 0)
    {
      totalFrames += read / 2;
      changing.Semitones = totalFrames < 48000 ? 0 : totalFrames < 96000 ? 12 : totalFrames < 144000 ? 0 : totalFrames < 192000 ? -12 : 0;
    }
    if (Math.Abs(totalFrames - 48000 * 8) > 512) throw new Exception("Changing pitch dropped or duplicated music.");
    var changingSpeedTone = new SignalGenerator(48000, 2) { Frequency = 440, Gain = 0.2, Type = SignalGeneratorType.Sin };
    using var changingSpeed = new DspSource(changingSpeedTone.Take(TimeSpan.FromSeconds(8))) { OutputVolume = 1 };
    double expectedSpeedFrames = 0;
    int speedFrames = 0;
    while (true)
    {
      long before = changingSpeed.InputFrames;
      int speed = before < 48000 ? 100 : before < 96000 ? 50 : before < 192000 ? 200 : 100;
      changingSpeed.SpeedPercent = speed;
      int count = changingSpeed.Read(scratch, 0, scratch.Length);
      expectedSpeedFrames += (changingSpeed.InputFrames - before) * 100d / speed;
      speedFrames += count / 2;
      if (count == 0) break;
    }
    if (Math.Abs(speedFrames - expectedSpeedFrames) > 1) throw new Exception("Changing speed dropped or duplicated music.");
    var tails = new List<object>();
    foreach (int frames in new[] { 64, 1025 })
    foreach (int speed in new[] { 50, 200 })
    {
      var samples = new float[frames * 2];
      for (int i = 0; i < frames; i++) samples[i * 2] = samples[i * 2 + 1] = 0.2f;
      using var processor = new RubberBandProcessor { PitchSemiTones = speed == 50 ? -12 : 12, Tempo = speed / 100d };
      processor.PutSamples(samples, frames); processor.Flush();
      int tailFrames = 0, count;
      while ((count = processor.ReceiveSamples(scratch, scratch.Length / 2)) > 0)
      {
        if (scratch.Take(count * 2).Any(value => !float.IsFinite(value))) throw new Exception("Native pitch tail contains invalid samples.");
        tailFrames += count;
      }
      if (tailFrames != (int)Math.Round(frames * 100d / speed)) throw new Exception($"Native pitch tail length is wrong: {frames}, {speed}, {tailFrames}.");
      tails.Add(new { frames, speed, outputFrames = tailFrames });
    }
    return new { modes = results, switchingPitchFrames = totalFrames, expectedSwitchingFrames = 48000 * 8,
      switchingSpeedFrames = speedFrames, expectedSpeedFrames, tails };
  }

}
