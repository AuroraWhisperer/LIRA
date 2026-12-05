internal static class KugouPlayerChecks
{
  public static async Task Run()
  {
    string caption = "LIRAProbe A - LIRA Test - 酷狗音乐 ";
    SongIdentity? ReadWindow() => SongMonitor.SelectWindowSong([new(41, caption, "kugou_ui", 100)]);
    var incompleteMedia = new SongIdentity("LIRA Test", "", "", 0);
    var monitor = await SongMonitor.Start(_ => Task.FromResult<SongIdentity?>(incompleteMedia), ReadWindow,
      Array.Empty<string>, CancellationToken.None, preferWindow: true);
    caption = " Test - 酷狗音乐 LIRAProbe A - LIRA";
    if (await monitor.HasChanged()) throw new Exception("KuGou's scrolling caption must not interrupt the same song.");
    caption = "LIRAProbe B - LIRA Test - 酷狗音乐 ";
    if (!await monitor.HasChanged()) throw new Exception("A real KuGou song change must end processing.");
    caption = "酷狗音乐";
    if (ReadWindow() != null) throw new Exception("An idle KuGou window cannot identify a song.");

    var app = new AudioApp(41, "KuGou", "", true, "", "speakers", true);
    if (AudioSession.AutoApp([app], null) != app || !SongMonitor.MatchesApp("kugou", app.Name))
      throw new Exception("The KuGou client must participate in automatic player and media-session selection.");
    Console.WriteLine("KuGou player selection and scrolling-song identity checks passed.");
  }
}
