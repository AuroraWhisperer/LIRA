using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.ExceptionServices;
using System.Text.Json;
using NAudio.Wave;

internal static class PlaybackShutdownChecks
{
  const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
  static T Bare<T>() where T : class => (T)RuntimeHelpers.GetUninitializedObject(typeof(T));
  static void Set(object target, string field, object? value) => target.GetType().GetField(field, Private)!.SetValue(target, value);
  static object? Get(object target, string field) => target.GetType().GetField(field, Private)!.GetValue(target);
  static void Check(bool condition, string message) { if (!condition) throw new Exception(message); }

  static void Call(object target, string method, params object[] arguments)
  {
    try { target.GetType().GetMethod(method, Private)!.Invoke(target, arguments); }
    catch (TargetInvocationException error) when (error.InnerException != null)
    { ExceptionDispatchInfo.Capture(error.InnerException).Throw(); }
  }

  public static async Task Run(string scratch)
  {
    string root = Path.Combine(Path.GetFullPath(scratch), "audio-shutdown-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(root);
    string? previousData = Environment.GetEnvironmentVariable("LIRA_AUDIO_DATA_DIR");
    string? previousDevice = Environment.GetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR");
    Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", root);
    Environment.SetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR", root);
    try
    {
      var failures = new List<Exception>();
      try { await CheckDirectSoundDrain(); } catch (Exception error) { failures.Add(error); }
      try { CheckPcmOwner(); } catch (Exception error) { failures.Add(error); }
      try { await CheckEngineOwner(); } catch (Exception error) { failures.Add(error); }
      try { CheckDisposedSession(); } catch (Exception error) { failures.Add(error); }
      if (failures.Count > 0) throw new AggregateException(failures);
      Console.WriteLine("Playback shutdown passed: DirectSound failure drain, retained PCM/engine ownership and safe retry.");
    }
    finally
    {
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DATA_DIR", previousData);
      Environment.SetEnvironmentVariable("LIRA_AUDIO_DEVICE_DATA_DIR", previousDevice);
      if (Path.GetDirectoryName(root) != Path.GetFullPath(scratch)) throw new Exception("Unsafe fixture cleanup path.");
      Directory.Delete(root, true);
    }
  }

  static async Task CheckDirectSoundDrain()
  {
    // The NAudio constructor does not open a device. Never call Play or enumerate endpoints.
    Type wrapperType = typeof(PlaybackOutputs).GetNestedType("DirectSoundPlayer", BindingFlags.NonPublic)!;
    var wrapper = (IWavePlayer)Activator.CreateInstance(wrapperType, Private | BindingFlags.Public, null, new object[] { Guid.Empty }, null)!;
    var driver = (DirectSoundOut)Get(wrapper, "player")!;
    object driverLock = Get(driver, "m_LockObject")!;
    using var entered = new ManualResetEventSlim();
    using var release = new ManualResetEventSlim();
    using var disposing = new ManualResetEventSlim();
    var thread = new Thread(() => {
      lock (driverLock) { entered.Set(); release.Wait(); }
    }) { IsBackground = true };
    Set(driver, "notifyThread", thread);
    thread.Start();
    entered.Wait();
    var shutdown = Task.Run(() => {
      disposing.Set();
      try { wrapper.Dispose(); }
      catch (PlatformNotSupportedException) { } // Fixed NAudio attempts Thread.Abort after its 50 ms lock timeout.
      return thread.IsAlive;
    });
    try
    {
      disposing.Wait();
      // Allow NAudio's failing Stop to return while the synthetic cleanup thread stays blocked.
      await Task.WhenAny(shutdown, Task.Delay(250));
      release.Set();
      Check(!await shutdown.WaitAsync(TimeSpan.FromSeconds(5)), "DirectSound Dispose returned with a live thread after the underlying Stop threw.");
    }
    finally { release.Set(); thread.Join(); wrapper.Dispose(); }
  }

  sealed class WaitingOutput : IWavePlayer
  {
    public bool Released;
    public int Disposals;
    public WaveFormat OutputWaveFormat => WaveFormat.CreateIeeeFloatWaveFormat(48000, 2);
    public PlaybackState PlaybackState => PlaybackState.Stopped;
    public float Volume { get; set; }
    public event EventHandler<StoppedEventArgs> PlaybackStopped { add { } remove { } }
    public void Init(IWaveProvider source) { }
    public void Play() => throw new Exception("A closing output must never restart.");
    public void Pause() { }
    public void Stop() { }
    public void Dispose()
    {
      Disposals++;
      if (!Released) throw new IOException("Synthetic output is still stopping.");
    }
  }

  static void CheckPcmOwner()
  {
    var pcm = Bare<PlaybackOutputContext>();
    var output = new WaitingOutput();
    Set(pcm, "output", output);
    using var timer = new System.Windows.Forms.Timer();
    Set(pcm, "timer", timer);
    try
    {
      try { Call(pcm, "Stop"); } catch (IOException) { }
      int previous = output.Disposals;
      using var pipe = new StringWriter();
      var original = Console.Out;
      try
      {
        Console.SetOut(pipe);
        // Invalid device syntax prevents hardware access even if the old closing gate is bypassed.
        Call(pcm, "Handle", "{\"id\":1,\"op\":\"open\",\"value\":{\"deviceId\":\"synthetic-invalid\",\"stream\":1}}");
      }
      finally { Console.SetOut(original); }
      Check(output.Disposals == previous + 1, "PCM reopen must retry the retained output exactly once before replying.");
      Check(!JsonSerializer.Deserialize<JsonElement>(pipe.ToString()).GetProperty("ok").GetBoolean(), "A blocked PCM reopen needs a failure reply.");

      pipe.GetStringBuilder().Clear();
      bool exited = false;
      pcm.ThreadExit += (_, _) => exited = true;
      var originalError = Console.Error;
      try
      {
        Console.SetOut(pipe);
        Console.SetError(new StringWriter());
        Set(pcm, "stream", 17L);
        Call(pcm, "Fault", "Synthetic device failure.");
        Call(pcm, "Close");
      }
      finally { Console.SetOut(original); Console.SetError(originalError); }
      Check(JsonSerializer.Deserialize<JsonElement>(pipe.ToString()).GetProperty("stream").GetInt64() == 17 && exited,
        "Failed cleanup must still publish the affected stream's fault and complete context exit.");
      output.Released = true;
      Call(pcm, "Stop");
      Check(Get(pcm, "output") == null, "PCM output must be released after cleanup succeeds.");
    }
    finally { output.Released = true; Call(pcm, "Stop"); GC.SuppressFinalize(pcm); }
  }

  static async Task CheckEngineOwner()
  {
    var session = Bare<AudioSession>();
    var engine = Bare<AudioEngine>();
    var engineOutput = new WaitingOutput();
    // A real, never-started capture catches attempts to dispose its CancellationTokenSource twice.
    Set(engine, "capture", new ProcessCapture());
    Set(engine, "output", engineOutput);
    Set(session, "engine", engine);
    Set(session, "source", "file");
    try
    {
      session.Stop();
      Check(Get(session, "engine") == null, "A partially released engine must not remain active for Tick or controls.");
      int previous = engineOutput.Disposals;
      Set(session, "ticks", 9);
      await session.Tick();
      Call(session, "ApplyControls");
      session.Snapshot(levelsOnly: true);
      Check(engineOutput.Disposals == previous, "Idle sampling must not repeatedly block on pending output cleanup.");
      try { await session.Start(); } catch (IOException) { }
      Check(engineOutput.Disposals == previous + 1, "Assistant start must finish the retained engine once before creating another.");
      engineOutput.Released = true;
      session.Stop();
      previous = engineOutput.Disposals;
      Call(session, "RequireIdle");
      session.Stop();
      Check(engineOutput.Disposals == previous, "Successful engine cleanup must release ownership without repeating disposed capture cleanup.");
    }
    finally { engineOutput.Released = true; session.Stop(); }
  }

  static void CheckDisposedSession()
  {
    var session = Bare<AudioSession>();
    var names = Bare<AudioDeviceNames>();
    Set(names, "disposed", true); // No notification registration or real devices in this fixture.
    Set(session, "names", names);
    var engine = Bare<AudioEngine>();
    var output = new WaitingOutput();
    Set(engine, "output", output);
    Set(session, "engine", engine);
    int frames = 0;
    session.Changed += () => frames++;
    try
    {
      session.Dispose();
      Check(Get(session, "engine") == null && Get(session, "stoppingEngine") == engine,
        "Disposal must retain failed cleanup outside the active session.");
      int attempts = output.Disposals;
      session.Dispose();
      Check(output.Disposals == attempts + 1, "Repeated disposal must retry pending cleanup even while it fails.");
      output.Released = true;
      session.Dispose();
      attempts = output.Disposals;
      session.Dispose();
      Check(Get(session, "stoppingEngine") == null && output.Disposals == attempts,
        "Completed disposal must not repeat released resources.");
      Check(frames == 0, "A closing session must not broadcast to a pipe that the caller may no longer drain.");
    }
    finally { output.Released = true; session.Dispose(); }
  }
}
