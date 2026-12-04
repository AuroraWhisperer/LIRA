$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName Accessibility
Add-Type -ReferencedAssemblies Accessibility,System.Core -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Accessibility;

/* NATIVE_PLAYER */

public sealed class KugouBarReader {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("oleacc.dll")] private static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IAccessible result);
  [DllImport("oleacc.dll")] private static extern int AccessibleChildren(IAccessible parent, int start, int count, [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex=2)] object[] children, out int obtained);

  public static string Caption(IntPtr hwnd) {
    var text = new StringBuilder(512);
    GetWindowText(hwnd, text, text.Capacity);
    return text.ToString();
  }

  public static int ProcessId(IntPtr hwnd) {
    int id;
    GetWindowThreadProcessId(hwnd, out id);
    return id;
  }

  public static IntPtr MainWindow(int[] pids, string trackCaption, string title) {
    title = (title ?? "").Trim();
    IntPtr window = IntPtr.Zero, fallback = IntPtr.Zero, titleMatch = IntPtr.Zero;
    int titleMatches = 0;
    while ((window = FindWindowEx(IntPtr.Zero, window, "kugou_ui", null)) != IntPtr.Zero) {
      int pid;
      GetWindowThreadProcessId(window, out pid);
      if (Array.IndexOf(pids, pid) < 0) continue;
      // The main player owns this child even when minimized. The lyrics window and dialogs do not.
      if (FindWindowEx(window, IntPtr.Zero, "kugou_mv_win", null) != IntPtr.Zero) return window;
      var caption = Caption(window).Trim();
      // Mini mode reparents the child, but the hidden main caption still follows the current track.
      if (!String.IsNullOrEmpty(trackCaption) && caption == trackCaption + " - 酷狗音乐") return window;
      // Preview sessions can omit the artist. A unique full-title suffix locates
      // the window; the sampled caption and track metadata are checked together later.
      if (String.IsNullOrEmpty(trackCaption) && !String.IsNullOrEmpty(title)) {
        string suffix = " - " + title + " - 酷狗音乐";
        if (caption.EndsWith(suffix, StringComparison.Ordinal) && caption.Length > suffix.Length) {
          titleMatch = window;
          titleMatches++;
        }
      }
      if (caption == "酷狗音乐") fallback = window;
    }
    if (titleMatches > 0) return titleMatches == 1 ? titleMatch : IntPtr.Zero;
    return fallback;
  }

  private const int Panel = 0, Client = 10, Link = 30, Text = 41, Button = 43, Slider = 51;
  private sealed class Node {
    public IAccessible Owner;
    public int Id, Index;
    public int Role { get { var role = Owner.get_accRole(Id); return role is int ? (int)role : -1; } }
    public int State { get { return Convert.ToInt32(Owner.get_accState(Id)); } }
    public bool Visible { get { return (State & (0x8000 | 0x20000000)) == 0; } } // Invisible or protected
    public string Name { get { return (Owner.get_accName(Id) ?? "").Trim(); } }
  }

  public sealed class Reading {
    public string Title, Artist, TimeText, Action;
    public long SampledAt;
  }

  private readonly List<IAccessible> acquired = new List<IAccessible>();
  private readonly List<int> route = new List<int>();
  private int[] barRoute;
  private IntPtr lastWindow;
  private long nextDiscovery;
  private Node trackLink;
  private string trackLabel;

  private Node[] Children(Node parent, int start = 0, int limit = 64) {
    int count = parent.Id == 0 ? Math.Min(limit, parent.Owner.accChildCount - start) : 0;
    if (count <= 0) return new Node[0];
    var values = new object[count];
    int obtained;
    if (AccessibleChildren(parent.Owner, start, count, values, out obtained) < 0) return new Node[0];
    var nodes = new List<Node>(obtained);
    for (int i = 0; i < obtained; i++) {
      var child = values[i] as IAccessible;
      if (child != null) {
        acquired.Add(child);
        nodes.Add(new Node { Owner = child, Index = start + i });
      } else if (values[i] is int) {
        nodes.Add(new Node { Owner = parent.Owner, Id = (int)values[i], Index = start + i });
      }
    }
    return nodes.ToArray();
  }

  private static bool HasProgressSlider(Node[] children) {
    return children.Any(n => n.Role == Slider && n.Visible && n.Name == "进度");
  }

  private Node FindBar(Node parent, ref int budget) {
    if (route.Count > 8 || --budget < 0) return null;
    var children = Children(parent);
    if (HasProgressSlider(children)) {
      barRoute = route.ToArray();
      return parent;
    }
    // KuGou puts the transport after its content panes. Only visit native containers.
    for (int i = children.Length - 1; i >= 0 && budget > 0; i--) {
      var child = children[i];
      int role = child.Role;
      if ((role != Panel && role != Client) || !child.Visible) continue;
      route.Add(child.Index);
      var bar = FindBar(child, ref budget);
      route.RemoveAt(route.Count - 1);
      if (bar != null) return bar;
    }
    return null;
  }

  private Node LocateBar(Node root, long now) {
    if (barRoute != null) {
      var node = root;
      foreach (int index in barRoute) {
        node = Children(node, index, 1).FirstOrDefault();
        if (node == null || !node.Visible) break;
      }
      if (node != null && node.Visible && HasProgressSlider(Children(node))) return node;
      barRoute = null;
    }
    if (now < nextDiscovery) return null;
    nextDiscovery = now + 3000;
    route.Clear();
    int budget = 160;
    return FindBar(root, ref budget);
  }

  private static readonly Regex TimePair = new Regex(@"^\d{1,3}:\d{2}\s*/\s*\d{1,3}:\d{2}$");

  private void ReadControls(Node parent, Reading reading, int depth, ref int budget) {
    if (depth > 8 || --budget < 0) return;
    bool previous = false, next = false;
    string action = null;
    foreach (var child in Children(parent)) {
      if (!child.Visible) continue; // A second, hidden transport has visible-looking button children.
      switch (child.Role) {
        case Panel:
          ReadControls(child, reading, depth + 1, ref budget);
          break;
        case Link:
          var parts = Children(child).Where(n => n.Role == Link && n.Visible).Select(n => n.Name).ToArray();
          var label = child.Name;
          if (parts.Length >= 2 && parts[0].Length > 0 && label.StartsWith(parts[0] + " - ", StringComparison.Ordinal)) {
            trackLink = child;
            trackLabel = label;
            reading.Title = parts[0];
            reading.Artist = label.Substring(parts[0].Length + 3).Trim();
          }
          break;
        case Text:
          var time = child.Name;
          if (TimePair.IsMatch(time)) {
            reading.TimeText = Agree(reading.TimeText, time);
            reading.SampledAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
          }
          break;
        case Button:
          var name = child.Name;
          previous |= name == "上一首";
          next |= name == "下一首";
          if ((name == "播放" || name == "暂停") && (child.State & 1) == 0) action = Agree(action, name);
          break;
      }
    }
    if (previous && next && action != null) reading.Action = Agree(reading.Action, action);
  }

  private static string Agree(string prior, string value) {
    return prior == null || prior == value ? value : "";
  }

  public Reading Read(IntPtr hwnd) {
    if (lastWindow != hwnd) { lastWindow = hwnd; barRoute = null; nextDiscovery = 0; }
    try {
      var iid = typeof(IAccessible).GUID;
      IAccessible root;
      if (AccessibleObjectFromWindow(hwnd, unchecked((uint)-4), ref iid, out root) != 0 || root == null) return null;
      acquired.Add(root);
      var bar = LocateBar(new Node { Owner = root }, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
      if (bar == null) return null;
      var reading = new Reading();
      int budget = 100;
      ReadControls(bar, reading, 0, ref budget);
      if (trackLink != null && trackLink.Name != trackLabel) return null;
      return reading;
    } catch (COMException) {
      barRoute = null;
      return null;
    } finally {
      trackLink = null;
      for (int i = acquired.Count - 1; i >= 0; i--) Marshal.ReleaseComObject(acquired[i]);
      acquired.Clear();
    }
  }
}
'@

function Wait-MediaResult($operation, [Type]$type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (!$task.Wait(2000)) { throw 'SMTC timeout' }
  return $task.Result
}

function Read-KugouSession {
  if (!$manager) { return }
  foreach ($session in $manager.GetSessions()) {
    $id = $session.SourceAppUserModelId
    if ($id -notmatch '^(?:kugou|(?:.*[\\/])?kugou\.exe)$') { continue }
    $result = @{ appId = $id }
    try {
      $media = Wait-MediaResult ($session.TryGetMediaPropertiesAsync()) $mediaType
      $result.title = $media.Title
      $result.artist = $media.Artist
    } catch {}
    try {
      $info = $session.GetPlaybackInfo()
      $result.playbackStatus = $info.PlaybackStatus.ToString()
      $result.playbackRate = $info.PlaybackRate
    } catch {}
    try {
      $timeline = $session.GetTimelineProperties()
      $result.positionMs = $timeline.Position.TotalMilliseconds
      $result.durationMs = $timeline.EndTime.TotalMilliseconds
      $result.timelineUpdatedAt = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
    } catch {}
    return $result
  }
}

if ($MyInvocation.InvocationName -eq '.') { return }
$manager = $null
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
  $mediaType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } | Select-Object -First 1
  $manager = Wait-MediaResult ($managerType::RequestAsync()) $managerType
} catch {} # MSAA works on its own when SMTC is unavailable.

$reader = [KugouBarReader]::new()
$nativePlayer = [KugouNativePlayer]::new()
while ($true) {
  $processes = [Diagnostics.Process]::GetProcessesByName('KuGou')
  try {
    $sample = @{ detected = $processes.Length -gt 0 }
    if ($sample.detected) {
      try { $sample.smtc = Read-KugouSession } catch {}
      $trackCaption = ''
      if ($sample.smtc.artist -and $sample.smtc.title) {
        $trackCaption = $sample.smtc.artist.Trim() + ' - ' + $sample.smtc.title.Trim()
      }
      $window = [KugouBarReader]::MainWindow([int[]]$processes.Id, $trackCaption, $sample.smtc.title)
      if ($window -ne [IntPtr]::Zero) {
        $caption = [KugouBarReader]::Caption($window)
        $native = $nativePlayer.Read([KugouBarReader]::ProcessId($window))
        try { $bar = $reader.Read($window) } catch { $bar = $null }
        $sample.windowTitle = [KugouBarReader]::Caption($window)
        if ($caption -ceq $sample.windowTitle) {
          if ($bar) {
            $sample.bar = @{ title = $bar.Title; artist = $bar.Artist; timeText = $bar.TimeText
              action = $bar.Action; sampledAt = $bar.SampledAt }
          }
          if ($native) {
            $sample.native = @{ positionMs = $native.PositionMs; durationMs = $native.DurationMs; sampledAt = $native.SampledAt
              sourceTrackId = $native.SourceTrackId; trackCaption = $native.TrackCaption }
          }
        }
      } else { $nativePlayer.Dispose() }
    } else { $nativePlayer.Dispose() }
  } catch { $sample = @{ error = $true } }
  finally { foreach ($process in $processes) { $process.Dispose() } }
  [Console]::WriteLine(($sample | ConvertTo-Json -Depth 3 -Compress))
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 500
}
