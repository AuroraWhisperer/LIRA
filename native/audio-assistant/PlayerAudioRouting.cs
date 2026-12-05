using System.Diagnostics;
using NAudio.CoreAudioApi;

internal sealed record PlayerEndpoint(string Id, string Name, bool PlayerActive, bool OtherActive, bool SystemDefault, bool Muted = false);
internal enum PlayerRouteMode { Isolate, AlreadyMuted, MixerSplit }
internal sealed record PlayerRoute(string IsolationId, string OutputId, PlayerRouteMode Mode = PlayerRouteMode.Isolate);

internal static class PlayerAudioRouting
{
  static readonly StringComparer Ids = StringComparer.OrdinalIgnoreCase;
  internal const string MixerSplit = "mixer-split";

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
          endpoints.Add(new(id, names.Get(id, () => device.FriendlyName), use.Player, use.Other, defaults.Contains(id),
            use.Player && device.AudioEndpointVolume.Mute && !BroadcastForwarding.IsDevice(device)));
        }
      }
      PlayerRoute? route;
      var selected = endpoints.FirstOrDefault(e => Ids.Equals(e.Id, selectedIsolation));
      try { route = Select(endpoints, multimedia, selectedIsolation, selectedOutput, asio); }
      catch (InvalidOperationException error) when (selected?.OtherActive == true)
      {
        throw new InvalidOperationException(error.Message
          + AudioDevices.OccupiedChannelDetails(devices, selected.Id, pid, selected.Name), error);
      }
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
    if (endpoints.Count == 0) throw new InvalidOperationException("输出设备不可用，请检查连接后重新选择。");
    if (selectedOutput.Length > 0 && !asio && Find(selectedOutput) == null)
      throw new InvalidOperationException("输出设备不可用，请检查连接后重新选择。");
    var playing = endpoints.Where(e => e.PlayerActive).ToArray();
    var current = playing.Length == 1 ? playing[0] : null;
    bool mixerSplit = selectedIsolation == MixerSplit;
    bool alreadyMuted = current?.Muted == true && (selectedIsolation.Length == 0 || Ids.Equals(selectedIsolation, current.Id));
    if (mixerSplit || alreadyMuted)
    {
      if (playing.Length == 0) return null;
      if (current == null)
        throw new InvalidOperationException("分轨需要播放器仅在一条原声通道播放。");
      string final = selectedOutput.Length > 0 ? selectedOutput : defaultOutput;
      if (Ids.Equals(final, current.Id) && selectedOutput.Length == 0)
      {
        var alternatives = endpoints.Where(e => e != current).ToArray();
        if (alternatives.Length == 1) final = alternatives[0].Id;
      }
      if (final.Length == 0 || !asio && Ids.Equals(final, current.Id))
        throw new InvalidOperationException("原声通道与最终输出不能相同，请选择接入直播混音的独立最终输出。");
      return new(current.Id, final, mixerSplit ? PlayerRouteMode.MixerSplit : PlayerRouteMode.AlreadyMuted);
    }

    var isolation = Find(selectedIsolation);
    if (selectedIsolation.Length > 0 && isolation == null)
      throw new InvalidOperationException("所选原声通道已断开，请重新连接或改用自动选择。");
    if (isolation?.OtherActive == true)
      throw new InvalidOperationException("原声通道正被其他活跃音频会话占用，请关闭占用或改用自动选择。");
    if (isolation != null && !asio && Ids.Equals(isolation.Id, selectedOutput))
      throw new InvalidOperationException("原声通道与最终输出不能相同，请另选最终输出。");
    if (endpoints.Count == 1 && !asio)
      throw new InvalidOperationException("仅检测到一个可用播放通道，无法分开原声与伴奏。");

    string output = selectedOutput;
    var defaultDevice = Find(defaultOutput);
    if (output.Length == 0)
    {
      if (playing.Length == 0) return null;
      var original = playing.Length == 1 ? playing[0] : playing.FirstOrDefault(e => Ids.Equals(e.Id, defaultOutput));
      if (original == null)
        throw new InvalidOperationException("播放器同时向多个设备输出，请手动选择最终输出后再开始。");
      output = original.Id;
      // A mixer can expose a numbered virtual output alongside its analog outputs.
      // Keep the song on that bus if it is private; an occupied bus stays the final mix.
      bool onVirtualOutput = AudioDevices.IsIsolationDevice(original.Name)
        || original.Name.StartsWith("Virtual Out ", StringComparison.OrdinalIgnoreCase);
      if (isolation == null && !original.SystemDefault && !original.OtherActive
        && onVirtualOutput && defaultDevice != null) isolation = original;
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
