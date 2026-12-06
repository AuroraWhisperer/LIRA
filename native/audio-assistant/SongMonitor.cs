using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Windows.Media.Control;

internal sealed record SongIdentity(string Title, string Artist, string Album, int Track);
internal readonly record struct PlayerWindow(uint Pid, string Title, string ClassName, long Area);

internal sealed class SongMonitor(Func<CancellationToken, Task<SongIdentity?>> read, SongIdentity initial,
  Func<IEnumerable<string>> readPlayingPlayers)
{
  HashSet<string> playingPlayers = new(readPlayingPlayers(), StringComparer.OrdinalIgnoreCase);

  public async Task<bool> HasChanged(CancellationToken cancellation = default)
  {
    var current = await read(cancellation);
    return current != null && current != initial;
  }

  public bool HasPlayerChanged()
  {
    var current = new HashSet<string>(readPlayingPlayers(), StringComparer.OrdinalIgnoreCase);
    bool started = current.Except(playingPlayers).Any();
    playingPlayers = current;
    return started;
  }

  public static async Task<SongMonitor> Start(AudioApp app, CancellationToken cancellation)
  {
    GlobalSystemMediaTransportControlsSessionManager? manager = null;
    GlobalSystemMediaTransportControlsSession? session = null;
    try
    {
      manager = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync().AsTask(cancellation).WaitAsync(TimeSpan.FromSeconds(3), cancellation);
      session = manager.GetSessions().FirstOrDefault(item => MatchesApp(item.SourceAppUserModelId, app.Name));
    }
    catch (Exception error) when (error is not OperationCanceledException) { manager = null; }
    IEnumerable<string> ReadPlayingPlayers() => manager == null ? Array.Empty<string>() : manager.GetSessions()
      .Where(item => !MatchesApp(item.SourceAppUserModelId, app.Name)
        && AudioDevices.IsMusicPlayer(MediaAppName(item.SourceAppUserModelId))
        && item.GetPlaybackInfo().PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing)
      .Select(item => item.SourceAppUserModelId);
    async Task<SongIdentity?> ReadMedia(CancellationToken token)
    {
      if (session == null) return null;
      var current = manager!.GetSessions().FirstOrDefault(item => item.SourceAppUserModelId == session.SourceAppUserModelId);
      if (current == null) return null;
      var media = await current.TryGetMediaPropertiesAsync().AsTask(token).WaitAsync(TimeSpan.FromSeconds(2), token);
      return string.IsNullOrWhiteSpace(media?.Title) ? null : new(media.Title.Trim(), media.Artist.Trim(), media.AlbumTitle.Trim(), media.TrackNumber);
    }
    return await Start(ReadMedia, () => ReadWindow(app), ReadPlayingPlayers, cancellation,
      preferWindow: app.Name.Equals("KuGou", StringComparison.OrdinalIgnoreCase));
  }

  internal static async Task<SongMonitor> Start(Func<CancellationToken, Task<SongIdentity?>> readMedia,
    Func<SongIdentity?> readWindow, Func<IEnumerable<string>> readPlayers, CancellationToken cancellation,
    bool preferWindow = false)
  {
    cancellation.ThrowIfCancellationRequested();
    // KuGou can keep incomplete SMTC metadata when a local track changes.
    if (preferWindow && readWindow() is { } preferredWindow)
      return new SongMonitor(_ => Task.FromResult(readWindow()), preferredWindow, readPlayers);
    SongIdentity? media = null;
    try { media = await readMedia(cancellation); }
    catch (Exception error) when (error is TimeoutException or COMException or UnauthorizedAccessException) { }
    cancellation.ThrowIfCancellationRequested();
    if (media != null) return new SongMonitor(readMedia, media, readPlayers);
    var windowSong = readWindow();
    if (windowSong == null) throw new InvalidOperationException("尚未识别当前歌曲，未接管音频。请先播放歌曲，并开启播放器的系统媒体信息或歌曲窗口标题，以便切歌时自动恢复原声。");
    return new SongMonitor(_ => Task.FromResult(readWindow()), windowSong, readPlayers);
  }

  static string MediaAppName(string appId)
  {
    if (appId.Equals("Tencent.QQMusic", StringComparison.OrdinalIgnoreCase)) return "QQMusic";
    if (appId.Equals("com.aurorawhisperer.lira", StringComparison.OrdinalIgnoreCase)) return "LIRA";
    return appId.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? Path.GetFileNameWithoutExtension(appId) : appId;
  }
  internal static bool MatchesApp(string appId, string name) => MediaAppName(appId).Equals(name, StringComparison.OrdinalIgnoreCase);

  static SongIdentity? ReadWindow(AudioApp app)
  {
    var processes = Process.GetProcessesByName(app.Name);
    try
    {
      var pids = processes.Select(process => process.Id).ToHashSet();
      bool netease = app.Name.Equals("cloudmusic", StringComparison.OrdinalIgnoreCase);
      bool kugou = app.Name.Equals("KuGou", StringComparison.OrdinalIgnoreCase);
      var windows = new List<PlayerWindow>();
      EnumWindows((window, _) => {
        GetWindowThreadProcessId(window, out uint pid);
        if (!pids.Contains((int)pid)) return true;
        var text = new StringBuilder(1024);
        GetWindowText(window, text, text.Capacity);
        string title = kugou ? text.ToString() : text.ToString().Trim();
        if (title.Length == 0 || title.Contains("MediaPlayer")) return true;
        text.Clear();
        if (netease || kugou) GetClassName(window, text, text.Capacity);
        if (kugou && text.ToString() != "kugou_ui") return true;
        GetWindowRect(window, out var rect);
        long area = (long)Math.Max(0, rect.Right - rect.Left) * Math.Max(0, rect.Bottom - rect.Top);
        windows.Add(new(pid, title, text.ToString(), area));
        return true;
      }, IntPtr.Zero);
      return SelectWindowSong(windows);
    }
    finally { foreach (var process in processes) process.Dispose(); }
  }

  internal static SongIdentity? SelectWindowSong(List<PlayerWindow> windows)
  {
    foreach (var window in windows.OrderByDescending(item => item.Area))
    {
      string title = window.Title;
      if (window.ClassName == "kugou_ui")
      {
        // KuGou rotates the entire caption, including its brand and spaces.
        // Restore the undivided track caption without guessing artist order.
        const string brand = " - 酷狗音乐 ";
        string rotated = title + title;
        int brandAt = rotated.IndexOf(brand, StringComparison.Ordinal);
        if (title.Length > brand.Length && brandAt >= 0 && brandAt < title.Length)
        {
          string track = rotated.Substring(brandAt + brand.Length, title.Length - brand.Length).Trim();
          if (track.Length > 0) return new(track, "", "", 0);
        }
        continue;
      }
      int separator = title.LastIndexOf(" - ", StringComparison.Ordinal);
      if (separator > 0 && separator + 3 < title.Length)
        return new(title[..separator].Trim(), title[(separator + 3)..].Trim(), "", 0);
      // NetEase displays only the title when the track has no artist. Its tray
      // window mirrors the player caption; exclude the idle application caption.
      if (window.ClassName == "OrpheusBrowserHost" && title != "网易云音乐"
        && !title.Equals("NetEase Cloud Music", StringComparison.OrdinalIgnoreCase)
        && !title.Equals("CloudMusic", StringComparison.OrdinalIgnoreCase)
        && windows.Any(other => other.Pid == window.Pid && other.ClassName == "icon" && other.Title == title))
        return new(title, "", "", 0);
    }
    return null;
  }

  delegate bool WindowCallback(IntPtr window, IntPtr parameter);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr parameter);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
}
