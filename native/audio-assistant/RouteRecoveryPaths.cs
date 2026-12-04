internal static class RouteRecoveryPaths
{
  public static string DirectoryPath => Path.Combine(Program.DeviceDataDirectory is { } root
    ? Path.Combine(root, "audio-assistant") : Program.DataDirectory, "routes");

  public static IEnumerable<string> Records(Action<Exception>? onError = null)
  {
    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (string audioDirectory in AudioDirectories(onError))
    {
      string routes = Path.GetFullPath(Path.Combine(audioDirectory, "routes"));
      if (!seen.Add(routes) || !PlainDirectory(audioDirectory, onError) || !PlainDirectory(routes, onError)) continue;
      foreach (string path in Entries(routes, false, onError))
      {
        if (Attributes(path, onError) is { } attributes && (attributes & FileAttributes.ReparsePoint) == 0) yield return path;
      }
    }
  }

  static IEnumerable<string> AudioDirectories(Action<Exception>? onError)
  {
    // Keep old journals in place: a running released guard still owns that path.
    yield return Path.GetDirectoryName(DirectoryPath)!;
    yield return Program.DataDirectory;
    if (Program.DeviceDataDirectory is not { } root) yield break;
    string workspaces = Path.Combine(root, "account-workspaces");
    if (!PlainDirectory(workspaces, onError)) yield break;
    foreach (string workspace in Entries(workspaces, true, onError))
    {
      string name = Path.GetFileName(workspace);
      if (name.Length != 64 || !name.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f')) continue;
      string data = Path.Combine(workspace, "data");
      // Published account paths only; never follow links or migration staging copies.
      if (PlainDirectory(workspace, onError) && PlainDirectory(data, onError)) yield return Path.Combine(data, "audio-assistant");
    }
  }

  static bool PlainDirectory(string path, Action<Exception>? onError) => Attributes(path, onError) is { } attributes
    && (attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == FileAttributes.Directory;

  static FileAttributes? Attributes(string path, Action<Exception>? onError)
  {
    try { return File.GetAttributes(path); }
    catch (FileNotFoundException) { return null; }
    catch (DirectoryNotFoundException) { return null; }
    catch (Exception error) when (onError != null && error is IOException or UnauthorizedAccessException)
    { onError(error); return null; }
  }

  static string[] Entries(string path, bool directories, Action<Exception>? onError)
  {
    // Recovery can continue after a bad directory; takeover calls without a callback stay strict.
    try
    {
      return directories ? Directory.GetDirectories(path) : Directory.GetFiles(path, "*.json");
    }
    catch (DirectoryNotFoundException) { return Array.Empty<string>(); }
    catch (Exception error) when (onError != null && error is IOException or UnauthorizedAccessException)
    { onError(error); return Array.Empty<string>(); }
  }
}
