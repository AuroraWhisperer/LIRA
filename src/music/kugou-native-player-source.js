'use strict';

// Observed in the 64-bit KuGou 20.1.61 player. Validate the code owning each
// field before reading it; do not execute client code or infer time from UI %.
const KUGOU_NATIVE_PLAYER_SOURCE = String.raw`
public sealed class KugouNativeSnapshot {
  public double PositionMs, DurationMs;
  public long SampledAt;
  public string SourceTrackId, TrackCaption;
}

public sealed class KugouNativePlayer : IDisposable {
  internal const string ManagerPattern = "48 8B 05 ? ? ? ? B9 01 00 00 00 48 3B C1 77 5F 33 C0 F0 48 0F B1 0D ? ? ? ? 75 46 B9 D0 00 00 00 E8 ? ? ? ? 48 89 44 24 30 48 85 C0 74 0D 48 8B C8 E8 ? ? ? ?";
  internal const string ProgressPattern = "4D 89 7E 18 49 8B 46 40 49 2B 46 38";
  internal const string InfoPattern = "40 53 48 83 EC 20 48 8B 81 E0 00 00 00 48 8B DA 4C 8B 40 70 41 0F 10 00 0F 11 02 41 0F 10 48 10 0F 11 4A 10";
  [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("kernel32.dll")] private static extern bool ReadProcessMemory(IntPtr process, IntPtr address,
    [Out] byte[] data, int size, out IntPtr obtained);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  private IntPtr process;
  private int processId, playerSize, engineSize;
  private long playerBase, engineBase, managerAddress;
  private bool trackLayout;

  public void Dispose() {
    if (process != IntPtr.Zero) CloseHandle(process);
    process = IntPtr.Zero;
    processId = 0;
    managerAddress = playerBase = engineBase = 0;
    trackLayout = false;
  }

  private byte[] ReadBytes(long address, int size) {
    if (address < 0x10000 || address > 0x7FFFFFFFFFFF - size || size < 1 || size > 32 * 1024 * 1024)
      throw new InvalidOperationException("Invalid playback read");
    var data = new byte[size];
    IntPtr obtained;
    if (!ReadProcessMemory(process, new IntPtr(address), data, size, out obtained) || obtained.ToInt64() != size)
      throw new InvalidOperationException("Playback read unavailable");
    return data;
  }

  private void Attach(int id) {
    Dispose();
    processId = id;
    try {
      using (var target = System.Diagnostics.Process.GetProcessById(id)) {
        if (!String.Equals(target.ProcessName, "KuGou", StringComparison.OrdinalIgnoreCase)) return;
        foreach (System.Diagnostics.ProcessModule module in target.Modules) {
          if (String.Equals(module.ModuleName, "kugou.dll", StringComparison.OrdinalIgnoreCase)) {
            playerBase = module.BaseAddress.ToInt64();
            playerSize = module.ModuleMemorySize;
          } else if (String.Equals(module.ModuleName, "kgplayer.dll", StringComparison.OrdinalIgnoreCase)) {
            engineBase = module.BaseAddress.ToInt64();
            engineSize = module.ModuleMemorySize;
          }
        }
        if (playerBase == 0 || engineBase == 0) { processId = 0; return; }
        if (engineSize < 4096 || engineSize > 128 * 1024 * 1024) return;
        process = OpenProcess(0x0010, false, id); // PROCESS_VM_READ only
        if (process != IntPtr.Zero) managerAddress = Locate(ReadBytes, playerBase, playerSize, out trackLayout);
      }
    } catch {
      if (process != IntPtr.Zero) CloseHandle(process);
      process = IntPtr.Zero;
      managerAddress = 0;
    }
  }

  internal static int FindUnique(byte[] data, string pattern) {
    var tokens = pattern.Split(' ');
    var bytes = new int[tokens.Length];
    for (int i = 0; i < bytes.Length; i++) bytes[i] = tokens[i] == "?" ? -1 : Convert.ToInt32(tokens[i], 16);
    int found = -1;
    for (int offset = 0; offset <= data.Length - bytes.Length; offset++) {
      if (data[offset] != bytes[0]) continue;
      bool matches = true;
      for (int i = 1; i < bytes.Length; i++) {
        if (bytes[i] >= 0 && data[offset + i] != bytes[i]) { matches = false; break; }
      }
      if (!matches) continue;
      if (found >= 0) return -1;
      found = offset;
    }
    return found;
  }

  internal static long Locate(Func<long, int, byte[]> read, long module, int size, out bool trackLayout) {
    trackLayout = false;
    if (size < 4096 || size > 128 * 1024 * 1024) return 0;
    var header = read(module, 4096);
    if (BitConverter.ToUInt16(header, 0) != 0x5A4D) return 0;
    int pe = BitConverter.ToInt32(header, 0x3C);
    if (pe < 64 || pe > 1024 || BitConverter.ToUInt32(header, pe) != 0x4550 ||
        BitConverter.ToUInt16(header, pe + 4) != 0x8664 || BitConverter.ToUInt16(header, pe + 24) != 0x20B) return 0;
    int count = BitConverter.ToUInt16(header, pe + 6);
    int table = pe + 24 + BitConverter.ToUInt16(header, pe + 20);
    if (count < 1 || count > 32 || table < pe + 24 || table + count * 40 > header.Length) return 0;
    long codeStart = 0, dataStart = 0, dataEnd = 0;
    int codeSize = 0;
    for (int i = 0; i < count; i++) {
      int offset = table + i * 40;
      string name = Encoding.ASCII.GetString(header, offset, 8).TrimEnd('\0');
      int length = BitConverter.ToInt32(header, offset + 8), rva = BitConverter.ToInt32(header, offset + 12);
      uint flags = BitConverter.ToUInt32(header, offset + 36);
      if (rva < 4096 || length < 1 || (long)rva + length > size) return 0;
      if (name == ".text" && (flags & 0x60000020) == 0x60000020 && length <= 32 * 1024 * 1024) {
        codeStart = module + rva;
        codeSize = length;
      }
      if (name == ".data" && (flags & 0xC0000000) == 0xC0000000) {
        dataStart = module + rva;
        dataEnd = dataStart + length;
      }
    }
    if (codeStart == 0 || dataStart == 0) return 0;
    var code = read(codeStart, codeSize);
    int match = FindUnique(code, ManagerPattern);
    if (match < 0) return 0;
    long address = codeStart + match + 7 + BitConverter.ToInt32(code, match + 3);
    if (address < dataStart || address > dataEnd - 8) return 0;
    // The playlist container below is specific to this verified 20.1.61.28014
    // implementation. Hash the already bounded code once on attach; unfamiliar
    // builds retain the independently validated clock and metadata fallback.
    using (var sha = System.Security.Cryptography.SHA256.Create()) {
      trackLayout = BitConverter.ToString(sha.ComputeHash(code)).Replace("-", "") ==
        "960C3D97B9A070CF3AC7D97F50C4B2499CD30C23A8ADF6FD51ACFA13079C980C";
    }
    return address;
  }

  private static long Pointer(Func<long, int, byte[]> read, long address) {
    long value = BitConverter.ToInt64(read(address, 8), 0);
    if (value < 0x10000 || value > 0x7FFFFFFFFFFF - 4096) throw new InvalidOperationException("Invalid playback pointer");
    return value;
  }

  private static bool Within(long address, int length, long module, int size) {
    return address >= module && address <= module + size - length;
  }

  private static long FindItem(Func<long, int, byte[]> read, long items, int songId, int linkOffset) {
    long sentinel = Pointer(read, items + 8);
    long link = BitConverter.ToInt64(read(sentinel + linkOffset, 8), 0) & ~1L;
    for (int i = 0; i < 64 && link != 0; i++) {
      long node = link - linkOffset, record = Pointer(read, node);
      int key = BitConverter.ToInt32(read(record, 4), 0);
      if (key == songId) return record;
      link = BitConverter.ToInt64(read(node + linkOffset + (songId < key ? 8 : 16), 8), 0);
    }
    return 0;
  }

  private static long TrackRecord(Func<long, int, byte[]> read, long hub, long queue, int listId, int songId,
    long module, int size) {
    long table = Pointer(read, queue);
    if (!Within(table, 0x140, module, size)) return 0;
    long getter = Pointer(read, table + 0x138), store;
    if (getter == module + 0xF720DC) {
      // Recent plays refer to the retained song record, not their display-row ID.
      long recent = Pointer(read, Pointer(read, queue + 0x28) + 0x48);
      long entry = FindItem(read, Pointer(read, recent + 0x38), songId, 0x10);
      if (entry == 0 || BitConverter.ToInt32(read(entry + 4, 4), 0) != 6) return 0;
      songId = BitConverter.ToInt32(read(entry + 0xC, 4), 0);
      queue = Pointer(read, Pointer(read, hub + 0x110) + 0x40);
      table = Pointer(read, queue);
      if (!Within(table, 0x140, module, size)) return 0;
      getter = Pointer(read, table + 0x138);
    }
    if (getter == module + 0x149DCB8 && Pointer(read, queue + 0x80) == module + 0xC50E4) {
      store = Pointer(read, Pointer(read, Pointer(read, Pointer(read, queue + 0x88))) + 0xC0);
    } else if (getter == module + 0xF26A88) {
      store = Pointer(read, Pointer(read, queue + 0x10) + 0x40);
      listId = 0;
    } else { return 0; }
    long head = Pointer(read, store + 0x40), node = Pointer(read, head + 8);
    for (int i = 0; i < 64 && read(node + 0x19, 1)[0] == 0; i++) {
      int key = BitConverter.ToInt32(read(node + 0x20, 4), 0);
      if (key == listId) return FindItem(read, Pointer(read, Pointer(read, node + 0x28) + 0x38), songId, 0xD0);
      node = Pointer(read, node + (listId < key ? 0 : 0x10));
    }
    return 0;
  }

  internal static string[] ReadTrack(Func<long, int, byte[]> read, long manager, long module, int size) {
    try {
      long hub = Pointer(read, manager + 0x40);
      long controller = Pointer(read, hub + 0x70);
      var selection = read(controller + 0x68, 16);
      int songId = BitConverter.ToInt32(selection, 0), listId = BitConverter.ToInt32(selection, 4);
      // Follow only the selected playlist and selected item, never enumerate the library.
      if (songId < 0 || listId < 0) return null;
      long record = TrackRecord(read, hub, Pointer(read, controller + 0x70), listId, songId, module, size);
      if (record == 0) return null;
      var hash = read(record + 0x38, 16);
      string id = BitConverter.ToString(hash).Replace("-", "");
      if (id == new string('0', 32)) return null;
      var name = read(record + 0x10, 32);
      long length = BitConverter.ToInt64(name, 16), capacity = BitConverter.ToInt64(name, 24);
      if (length < 1 || length > 260 || capacity < length || capacity > 32768) return null;
      long text = capacity > 7 ? Pointer(read, record + 0x10) : record + 0x10;
      string caption = Encoding.Unicode.GetString(read(text, (int)length * 2));
      int dot = caption.LastIndexOf('.');
      if (dot > 0 && new[] { ".mp3", ".flac", ".wav", ".m4a", ".ogg", ".ape", ".wma", ".kgm" }
          .Contains(caption.Substring(dot).ToLowerInvariant())) caption = caption.Substring(0, dot);
      // Re-read the selection and record fields after traversal to reject a concurrent change.
      if (!selection.SequenceEqual(read(controller + 0x68, 16)) ||
          !hash.SequenceEqual(read(record + 0x38, 16)) || !name.SequenceEqual(read(record + 0x10, 32))) return null;
      return new[] { id, caption };
    } catch { } // Missing identity must not discard a valid independent playback clock.
    return null;
  }

  internal static KugouNativeSnapshot ReadSnapshot(Func<long, int, byte[]> read, long address,
    long playerBase, int playerSize, long engineBase, int engineSize, bool trackLayout = false) {
    long manager = Pointer(read, address);
    long player = Pointer(read, manager + 0x18);
    // A replacement observer belongs to another playback mode; its layout is not assumed.
    if (BitConverter.ToInt64(read(manager + 0x38, 8), 0) != 0) return null;
    long observer = Pointer(read, manager + 0x30);
    long observerTable = Pointer(read, observer), playerTable = Pointer(read, player);
    if (!Within(observerTable, 0x60, playerBase, playerSize) || !Within(playerTable, 0xA8, engineBase, engineSize)) return null;
    long progressCallback = Pointer(read, observerTable + 0x58), infoWrapper = Pointer(read, playerTable + 0xA0);
    if (!Within(progressCallback, 272, playerBase, playerSize) || !Within(infoWrapper, 9, engineBase, engineSize)) return null;
    if (FindUnique(read(progressCallback, 272), ProgressPattern) < 0) return null;
    var wrapper = read(infoWrapper, 9);
    if (FindUnique(wrapper, "48 8B 49 48 E9") != 0) return null;
    long infoGetter = infoWrapper + 9 + BitConverter.ToInt32(wrapper, 5);
    if (!Within(infoGetter, 36, engineBase, engineSize) || FindUnique(read(infoGetter, 36), InfoPattern) != 0) return null;

    long engine = Pointer(read, player + 0x48), playback = Pointer(read, engine + 0xE0);
    long info = Pointer(read, playback + 0x70);
    var identity = trackLayout ? ReadTrack(read, manager, playerBase, playerSize) : null;
    var before = read(observer + 0x10, 16);
    int track = BitConverter.ToInt32(before, 0);
    long position = BitConverter.ToInt64(before, 8), duration = BitConverter.ToInt64(read(info + 0x18, 8), 0);
    // The ordinary whole-track clock is in 100 ns units. Edited playback ranges
    // use a different origin, so leave those to the existing media/UI fallback.
    var range = read(engine + 0x250, 16);
    if (track <= 0 || position < 0 || duration <= 0 || duration > 864000000000L || position > duration ||
        BitConverter.ToInt64(range, 0) != 0 || BitConverter.ToInt64(range, 8) != 0) return null;
    long sampledAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    if (Pointer(read, address) != manager || Pointer(read, manager + 0x18) != player ||
        BitConverter.ToInt64(read(manager + 0x38, 8), 0) != 0 ||
        Pointer(read, manager + 0x30) != observer || Pointer(read, player + 0x48) != engine ||
        Pointer(read, engine + 0xE0) != playback || Pointer(read, playback + 0x70) != info ||
        BitConverter.ToInt32(read(observer + 0x10, 4), 0) != track ||
        BitConverter.ToInt64(read(info + 0x18, 8), 0) != duration ||
        BitConverter.ToInt64(read(engine + 0x250, 8), 0) != 0 ||
        BitConverter.ToInt64(read(engine + 0x258, 8), 0) != 0) return null;
    var afterIdentity = trackLayout ? ReadTrack(read, manager, playerBase, playerSize) : null;
    if ((identity == null) != (afterIdentity == null) || (identity != null && !identity.SequenceEqual(afterIdentity))) return null;
    return new KugouNativeSnapshot { PositionMs = position / 10000.0, DurationMs = duration / 10000.0,
      SampledAt = sampledAt, SourceTrackId = identity == null ? null : identity[0], TrackCaption = identity == null ? null : identity[1] };
  }

  public KugouNativeSnapshot Read(int id) {
    if (id != processId) Attach(id);
    if (process == IntPtr.Zero || managerAddress == 0) return null;
    try { return ReadSnapshot(ReadBytes, managerAddress, playerBase, playerSize, engineBase, engineSize, trackLayout); }
    catch { return null; }
  }
}
`;

module.exports = { KUGOU_NATIVE_PLAYER_SOURCE };
