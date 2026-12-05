using System.Diagnostics;
using NAudio.CoreAudioApi;

internal sealed record PlayerEndpoint(string Id, string Name, bool PlayerActive, bool OtherActive, bool SystemDefault);
internal sealed record PlayerRoute(string IsolationId, string OutputId);

internal static class PlayerAudioRouting
{
  static readonly StringComparer Ids = StringComparer.OrdinalIgnoreCase;

  public static async Task<PlayerRoute> Resolve(int pid, string selectedIsolation, string selectedOutput,
    bool asio, AudioDeviceNames names, CancellationToken cancellation)
  {
    using var process = Process.GetProcessById(pid);
    using var devices = new MMDeviceEnumerator();
    while (!process.HasExited)
    {
      cancellation.ThrowIfCancellationRequested();
      var defaults = AudioDevices.DefaultRenderIds(devices, out string multimedia);
      var endpoints = new List<PlayerEndpoint>();
      foreach (var device in devices.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
      {
        using (device)
        {
          string id = device.ID;
          var use = AudioDevices.EndpointUse(device, pid);
          endpoints.Add(new(id, names.Get(id, () => device.FriendlyName), use.Player, use.Other, defaults.Contains(id)));
        }
      }
      var route = Select(endpoints, multimedia, selectedIsolation, selectedOutput, asio);
      if (route != null) return route;
      // A paused player may have released its stream. Wait for its actual output or Stop.
      await Task.Delay(400, cancellation);
    }
    throw new InvalidOperationException("播放器已退出，无法确认原来的输出设备。");
  }

  internal static PlayerRoute? Select(IReadOnlyList<PlayerEndpoint> endpoints, string defaultOutput,
    string selectedIsolation, string selectedOutput, bool asio = false)
  {
    PlayerEndpoint? Find(string id) => endpoints.FirstOrDefault(e => Ids.Equals(e.Id, id));
    var isolation = Find(selectedIsolation);
    if (selectedIsolation.Length > 0 && isolation == null)
      throw new InvalidOperationException("所选原声通道已断开，请重新连接或改用自动选择。");
    if (isolation?.OtherActive == true)
      throw new InvalidOperationException("原声通道正被其他程序使用，请关闭占用或改用自动选择。");
    if (selectedOutput.Length > 0 && !asio && Find(selectedOutput) == null)
      throw new InvalidOperationException("输出设备不可用，请检查连接后重新选择。");
    if (isolation != null && !asio && Ids.Equals(isolation.Id, selectedOutput))
      throw new InvalidOperationException("原声通道与最终输出不能相同，请另选最终输出。");
    if (endpoints.Count == 0) throw new InvalidOperationException("输出设备不可用，请检查连接后重新选择。");
    if (endpoints.Count == 1 && !asio)
      throw new InvalidOperationException("仅检测到一个可用播放通道，无法分开原声与伴奏。");

    string output = selectedOutput;
    var defaultDevice = Find(defaultOutput);
    if (output.Length == 0)
    {
      var playing = endpoints.Where(e => e.PlayerActive).ToArray();
      if (playing.Length == 0) return null;
      var original = playing.Length == 1 ? playing[0] : playing.FirstOrDefault(e => Ids.Equals(e.Id, defaultOutput));
      if (original == null)
        throw new InvalidOperationException("播放器同时向多个设备输出，请手动选择最终输出后再开始。");
      output = original.Id;
      if (isolation == null && !original.SystemDefault && !original.OtherActive
        && AudioDevices.IsIsolationDevice(original.Name) && defaultDevice != null) isolation = original;
      if (isolation == original)
      {
        var alternatives = endpoints.Where(e => e != isolation && !AudioDevices.IsIsolationDevice(e.Name)).ToArray();
        if (defaultDevice != null && defaultDevice != isolation) output = defaultDevice.Id;
        else if (alternatives.Length == 1) output = alternatives[0].Id;
      }
    }
    if (isolation != null)
    {
      if (!asio && Ids.Equals(isolation.Id, output))
        throw new InvalidOperationException("原声通道与最终输出不能相同，请另选最终输出。");
      return new(isolation.Id, output);
    }

    // An automatic choice can mute the whole endpoint. Keep system/communications
    // defaults and every other active session available to the rest of Windows.
    var spare = endpoints.Where(e => !e.SystemDefault && !e.OtherActive && !Ids.Equals(e.Id, output))
      .Where(e => !asio || AudioDevices.IsIsolationDevice(e.Name))
      .OrderByDescending(e => e.PlayerActive)
      .ThenByDescending(e => AudioDevices.IsIsolationDevice(e.Name))
      .ThenBy(e => e.Id, Ids).FirstOrDefault();
    if (spare != null) return new(spare.Id, output);

    var originalOutput = Find(output);
    if (selectedOutput.Length == 0 && originalOutput is { PlayerActive: true, OtherActive: false, SystemDefault: false }
      && defaultDevice != null && defaultDevice != originalOutput)
      return new(originalOutput.Id, defaultDevice.Id);
    if (asio) throw new InvalidOperationException("ASIO 最终输出需要指定独立原声通道。");
    throw new InvalidOperationException("没有空闲的独立原声通道。其他设备正在使用或属于系统默认输出。");
  }
}
