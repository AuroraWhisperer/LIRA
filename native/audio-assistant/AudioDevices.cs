using System.Diagnostics;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;

internal record AudioApp(int Pid, string Name, string Title, bool Playing, string Device, string DeviceId, bool Active)
{
  public string[] ActiveEndpoints { get; init; } = Array.Empty<string>();
  public override string ToString() => $"{Name} · {Title}";
}

internal record AudioInputDevice(string Id, string Name, int Channels, int SampleRate, int BitsPerSample);

internal static class AudioDevices
{
  public static List<AudioApp> Apps(AudioDeviceNames? names = null, int? playbackProcessId = null)
  {
    var result = new List<AudioApp>();
    using var enumerator = new MMDeviceEnumerator();
    foreach (var device in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
    {
      using (device)
      {
        string deviceId = device.ID;
        string? deviceName = null;
        var sessions = device.AudioSessionManager.Sessions;
        for (int i = 0; i < sessions.Count; i++)
        {
          using var session = sessions[i];
          int pid = (int)session.GetProcessID;
          if (pid <= 0 || pid == Environment.ProcessId) continue;
          try
          {
            AudioApp? previous = null;
            foreach (var app in result)
              if (app.Pid == pid) { previous = app; break; }
            using var process = previous == null ? Process.GetProcessById(pid) : null;
            var name = previous?.Name ?? process!.ProcessName;
            if (pid == playbackProcessId) name = "LIRA";
            else if (name is "LiraAudioDemo" or "LiraAudioAssistant") continue;
            var title = previous?.Title ?? process!.MainWindowTitle;
            bool playing = session.AudioMeterInformation.MasterPeakValue > 0.0001f;
            deviceName ??= names?.Get(deviceId, () => device.FriendlyName) ?? device.FriendlyName;
            result.Add(new AudioApp(pid, name, string.IsNullOrWhiteSpace(title) ? $"PID {pid}" : title, playing, deviceName, deviceId,
              session.State == AudioSessionState.AudioSessionStateActive));
          }
          catch (ArgumentException) { }
        }
      }
    }
    return result.GroupBy(a => a.Pid).Select(g => g.OrderByDescending(a => a.Playing).First() with {
      ActiveEndpoints = g.Where(a => a.Active).Select(a => a.DeviceId).Distinct().ToArray(),
    }).OrderByDescending(a => a.Playing).ToList();
  }

  public static bool IsMusicPlayer(AudioApp app) => IsMusicPlayer(app.Name);
  public static bool IsMusicPlayer(string name) => name.Equals("QQMusic", StringComparison.OrdinalIgnoreCase)
    || name.Equals("cloudmusic", StringComparison.OrdinalIgnoreCase)
    || name.Equals("KuGou", StringComparison.OrdinalIgnoreCase)
    || name.Contains("WeSing", StringComparison.OrdinalIgnoreCase)
    || name.Equals("LIRA", StringComparison.OrdinalIgnoreCase);

  public static List<(string Id, string Name)> Outputs(AudioDeviceNames? names = null)
    => Endpoints(DataFlow.Render, names);

  public static List<(string Id, string Name)> Inputs(AudioDeviceNames? names = null)
    => Endpoints(DataFlow.Capture, names);

  static List<(string Id, string Name)> Endpoints(DataFlow flow, AudioDeviceNames? names)
  {
    using var enumerator = new MMDeviceEnumerator();
    return enumerator.EnumerateAudioEndPoints(flow, DeviceState.Active).Select(device => {
      using (device)
      {
        string id = device.ID;
        return (id, names?.Get(id, () => device.FriendlyName) ?? device.FriendlyName);
      }
    }).ToList();
  }

  public static MMDevice OpenEndpoint(string id, DataFlow flow)
  {
    using var enumerator = new MMDeviceEnumerator();
    var device = id.Length == 0 ? enumerator.GetDefaultAudioEndpoint(flow, Role.Multimedia) : enumerator.GetDevice(id);
    if (device.State == DeviceState.Active && device.DataFlow == flow) return device;
    device.Dispose();
    throw new InvalidOperationException(flow == DataFlow.Render
      ? "输出设备不可用，请检查连接后重新选择。" : "输入设备不可用，请检查连接后重新选择。");
  }

  public static AudioInputDevice DescribeInput(string id, bool loopback)
  {
    using var device = OpenEndpoint(id, loopback ? DataFlow.Render : DataFlow.Capture);
    var format = device.AudioClient.MixFormat;
    return new(device.ID, device.FriendlyName, format.Channels, format.SampleRate, format.BitsPerSample);
  }

  public static bool IsIsolationDevice(string name) => name.Contains("VB-Audio", StringComparison.OrdinalIgnoreCase)
    && name.Contains("CABLE", StringComparison.OrdinalIgnoreCase)
    || name.Contains("OMEN Cam & Voice", StringComparison.OrdinalIgnoreCase);

  public static string DefaultOutputId()
  {
    using var enumerator = new MMDeviceEnumerator();
    using var device = enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
    return device.ID;
  }

  public static HashSet<string> DefaultRenderIds(MMDeviceEnumerator devices, out string multimedia)
  {
    var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    multimedia = "";
    foreach (var role in new[] { Role.Multimedia, Role.Console, Role.Communications })
    {
      if (!devices.HasDefaultAudioEndpoint(DataFlow.Render, role)) continue;
      using var device = devices.GetDefaultAudioEndpoint(DataFlow.Render, role);
      ids.Add(device.ID);
      if (role == Role.Multimedia) multimedia = device.ID;
    }
    return ids;
  }

  public static (bool Player, bool Other) EndpointUse(MMDevice device, int pid)
  {
    bool player = false, other = false;
    var sessions = device.AudioSessionManager.Sessions;
    for (int i = 0; i < sessions.Count; i++)
    {
      using var session = sessions[i];
      if (session.State != AudioSessionState.AudioSessionStateActive) continue;
      if (session.GetProcessID == pid) player = true;
      else other = true;
      if (player && other) break;
    }
    return (player, other);
  }

  public static void CheckIsolation(MMDeviceEnumerator devices, MMDevice endpoint, int pid, bool automatic)
  {
    if (automatic && DefaultRenderIds(devices, out _).Contains(endpoint.ID))
      throw new InvalidOperationException("没有空闲的独立原声通道。所选通道已成为系统默认输出，请重新开启。");
    if (EndpointUse(endpoint, pid).Other)
      throw new InvalidOperationException("原声通道正被其他程序使用，请选择空闲的独立通道。");
  }

  public static string[] SessionEndpoints(int pid)
  {
    var found = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    using var enumerator = new MMDeviceEnumerator();
    foreach (var device in enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
    {
      using (device)
      {
        var sessions = device.AudioSessionManager.Sessions;
        for (int i = 0; i < sessions.Count; i++)
        {
          using var session = sessions[i];
          if (session.GetProcessID == pid && session.State == AudioSessionState.AudioSessionStateActive)
          {
            found.Add(device.ID);
            break;
          }
        }
      }
    }
    return found.ToArray();
  }

  public static async Task<bool> WaitForIsolation(int pid, string endpointId, bool automatic, CancellationToken cancellation)
  {
    using var process = Process.GetProcessById(pid);
    using var devices = new MMDeviceEnumerator();
    using var endpoint = devices.GetDevice(endpointId);
    for (int attempt = 0; attempt < 12;)
    {
      await Task.Delay(400, cancellation);
      if (process.HasExited) return false;
      CheckIsolation(devices, endpoint, pid, automatic);
      string[] endpoints = SessionEndpoints(pid);
      // A paused player can release every stream. Wait for playback without
      // spending the device-migration timeout; Stop still cancels and restores.
      if (endpoints.Length == 0) continue;
      if (endpoints.All(id => string.Equals(id, endpointId, StringComparison.OrdinalIgnoreCase))) return true;
      attempt++;
    }
    return false;
  }

}

internal sealed class AudioDeviceNames : IMMNotificationClient, IDisposable
{
  readonly ConcurrentDictionary<string, Lazy<string>> names = new(StringComparer.OrdinalIgnoreCase);
  readonly MMDeviceEnumerator enumerator = new();
  bool disposed;

  public AudioDeviceNames()
  {
    try { Marshal.ThrowExceptionForHR(enumerator.RegisterEndpointNotificationCallback(this)); }
    catch { enumerator.Dispose(); throw; }
  }

  public bool IsMuted(string endpointId)
  {
    using var device = enumerator.GetDevice(endpointId);
    return device.AudioEndpointVolume.Mute;
  }

  public void CheckIsolation(string endpointId, int pid, bool automatic)
  {
    using var endpoint = enumerator.GetDevice(endpointId);
    AudioDevices.CheckIsolation(enumerator, endpoint, pid, automatic);
  }

  public string Get(string id, Func<string> readName)
  {
    // Publish the entry before reading a slow property so a notification during
    // that read can invalidate it instead of leaving a stale value in the cache.
    var name = names.GetOrAdd(id, _ => new Lazy<string>(readName));
    try { return name.Value; }
    catch { names.TryRemove(id, out _); throw; }
  }

  public void Clear() => names.Clear();
  public void OnDeviceStateChanged(string id, DeviceState state) => names.TryRemove(id, out _);
  public void OnDeviceAdded(string id) => names.TryRemove(id, out _);
  public void OnDeviceRemoved(string id) => names.TryRemove(id, out _);
  public void OnPropertyValueChanged(string id, PropertyKey key) => names.TryRemove(id, out _);
  public void OnDefaultDeviceChanged(DataFlow flow, Role role, string id) { }

  public void Dispose()
  {
    if (disposed) return;
    disposed = true;
    try { Marshal.ThrowExceptionForHR(enumerator.UnregisterEndpointNotificationCallback(this)); }
    finally { enumerator.Dispose(); names.Clear(); }
  }
}
