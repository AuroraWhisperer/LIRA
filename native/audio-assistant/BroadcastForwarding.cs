using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;

internal static class BroadcastForwarding
{
  static readonly string Executable = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
    "NVIDIA Corporation", "NVIDIA Broadcast", "NVIDIA Broadcast.exe");

  public sealed record Target(string EndpointId, string SessionId, string InstanceId, int Pid, long Started, string SourceId);

  public static bool IsDevice(MMDevice device)
  {
    try
    {
      return device.DataFlow == DataFlow.Render
        && Same(AudioEndpointNames.Read(device.ID, PropertyKeys.PKEY_DeviceInterface_FriendlyName), "NVIDIA Broadcast");
    }
    catch (Exception error) when (Unavailable(error)) { return false; }
  }

  // Only the official receiver on its own virtual speakers is exempt from occupancy checks.
  public static bool IsReceiver(MMDevice device, int pid) => IsDevice(device) && ProcessStarted(pid, out _);

  public static Target? Find(MMDeviceEnumerator devices, MMDevice source)
  {
    if (!IsDevice(source)) return null;
    try
    {
      var receivers = new HashSet<int>();
      source.AudioSessionManager.RefreshSessions();
      var sourceSessions = source.AudioSessionManager.Sessions;
      for (int i = 0; i < sourceSessions.Count; i++)
      {
        using var session = sourceSessions[i];
        int pid = (int)session.GetProcessID;
        if (session.State == AudioSessionState.AudioSessionStateActive && !session.IsSystemSoundsSession
          && IsReceiver(source, pid)) receivers.Add(pid);
      }
      if (receivers.Count != 1) return null;
      int receiver = receivers.Single();
      if (!ProcessStarted(receiver, out long started)) return null;
      var candidates = new List<(Target Target, bool Active)>();
      foreach (var endpoint in devices.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
      {
        using (endpoint)
        {
          if (Same(endpoint.ID, source.ID)) continue;
          var sessions = endpoint.AudioSessionManager.Sessions;
          for (int i = 0; i < sessions.Count; i++)
          {
            using var session = sessions[i];
            var state = session.State;
            if (session.GetProcessID != receiver || session.IsSystemSoundsSession
              || state == AudioSessionState.AudioSessionStateExpired) continue;
            candidates.Add((new(endpoint.ID, session.GetSessionIdentifier, session.GetSessionInstanceIdentifier,
              receiver, started, source.ID), state == AudioSessionState.AudioSessionStateActive));
          }
        }
      }
      if (!ProcessStarted(receiver, out long currentStarted) || currentStarted != started) return null;
      var active = candidates.Where(candidate => candidate.Active).ToArray();
      if (active.Length == 1) return active[0].Target;
      return active.Length == 0 && candidates.Count == 1 ? candidates[0].Target : null;
    }
    catch (Exception error) when (Unavailable(error)) { return null; }
  }

  public static bool IsMuted(MMDeviceEnumerator devices, Target target)
    => WithSession(devices, target, session => session.SimpleAudioVolume.Mute);

  public static void Mute(MMDeviceEnumerator devices, Target target)
  {
    WithSession(devices, target, session => {
      session.SimpleAudioVolume.Mute = true;
      if (!session.SimpleAudioVolume.Mute)
        throw new InvalidOperationException("无法关闭 NVIDIA Broadcast 原声转发，已取消接管。");
      return true;
    });
  }

  // Callers journal only sessions that were unmuted before this operation took ownership.
  public static bool Restore(MMDeviceEnumerator devices, Target target)
  {
    try
    {
      using var endpoint = devices.GetDevice(target.EndpointId);
      if (endpoint.DataFlow != DataFlow.Render || Same(endpoint.ID, target.SourceId)) return false;
      Target? exact = null;
      var replacements = new List<Target>();
      var sessions = endpoint.AudioSessionManager.Sessions;
      for (int i = 0; i < sessions.Count; i++)
      {
        using var session = sessions[i];
        if (session.IsSystemSoundsSession || session.State == AudioSessionState.AudioSessionStateExpired
          || session.GetSessionIdentifier != target.SessionId) continue;
        int pid = (int)session.GetProcessID;
        if (!ProcessStarted(pid, out long started)) continue;
        var candidate = new Target(endpoint.ID, session.GetSessionIdentifier, session.GetSessionInstanceIdentifier,
          pid, started, target.SourceId);
        replacements.Add(candidate);
        if (pid == target.Pid && started == target.Started && candidate.InstanceId == target.InstanceId) exact = candidate;
      }
      var restore = exact ?? (replacements.Count == 1 ? replacements[0] : null);
      if (restore == null) return false;
      return WithSession(devices, restore, session => {
        if (session.SimpleAudioVolume.Mute) session.SimpleAudioVolume.Mute = false;
        return !session.SimpleAudioVolume.Mute;
      });
    }
    catch (Exception error) when (Unavailable(error)) { return false; }
  }

  static bool WithSession(MMDeviceEnumerator devices, Target target, Func<AudioSessionControl, bool> action)
  {
    if (!ProcessStarted(target.Pid, out long started) || started != target.Started)
      throw Changed();
    using var endpoint = devices.GetDevice(target.EndpointId);
    if (endpoint.DataFlow != DataFlow.Render || Same(endpoint.ID, target.SourceId)) throw Changed();
    var sessions = endpoint.AudioSessionManager.Sessions;
    for (int i = 0; i < sessions.Count; i++)
    {
      using var session = sessions[i];
      if (session.GetProcessID != target.Pid || session.IsSystemSoundsSession
        || session.State == AudioSessionState.AudioSessionStateExpired
        || session.GetSessionIdentifier != target.SessionId || session.GetSessionInstanceIdentifier != target.InstanceId) continue;
      if (!ProcessStarted(target.Pid, out started) || started != target.Started) throw Changed();
      return action(session);
    }
    throw Changed();
  }

  static bool ProcessStarted(int pid, out long started)
  {
    started = 0;
    if (pid <= 0) return false;
    try
    {
      using var process = Process.GetProcessById(pid);
      if (!Same(process.MainModule?.FileName, Executable)) return false;
      started = process.StartTime.ToUniversalTime().Ticks;
      return !process.HasExited;
    }
    catch (Exception error) when (Unavailable(error)) { return false; }
  }

  static InvalidOperationException Changed() => new("NVIDIA Broadcast 转发会话已变化，请重新开启当前歌曲处理。");
  static bool Same(string? left, string? right) => string.Equals(left, right, StringComparison.OrdinalIgnoreCase);
  static bool Unavailable(Exception error) => error is ArgumentException or InvalidOperationException or Win32Exception or COMException;
}
