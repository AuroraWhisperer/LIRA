'use strict';

// Read the current-track record used by QQ's own player, without executing or
// modifying its code. The x86 layout is verified against its string initializers.
const QQ_NATIVE_TRACK_SOURCE = String.raw`
public sealed class QQNativeTrack {
  public string Title, Artist;
  public uint SongId, DurationMs;
}

public sealed class QQNativeTrackReader : IDisposable {
  [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("kernel32.dll")] private static extern bool ReadProcessMemory(IntPtr process, IntPtr address,
    [Out] byte[] data, int size, out IntPtr obtained);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, int id);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Module32FirstW(IntPtr snapshot, ref ModuleEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Module32NextW(IntPtr snapshot, ref ModuleEntry entry);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct ModuleEntry {
    public uint Size, ModuleId, ProcessId, GlobalUsage, ProcessUsage;
    public IntPtr Base;
    public uint Length;
    public IntPtr Handle;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Path;
  }
  private IntPtr process;
  private int processId;
  private long trackAddress;

  public void Dispose() {
    if (process != IntPtr.Zero) CloseHandle(process);
    process = IntPtr.Zero;
    processId = 0;
    trackAddress = 0;
  }

  private byte[] ReadBytes(long address, int size) {
    if (address < 0x10000 || size < 1 || size > 32 * 1024 * 1024 || address > 0x100000000L - size)
      throw new InvalidOperationException("Invalid track read");
    var data = new byte[size];
    IntPtr obtained;
    if (!ReadProcessMemory(process, new IntPtr(address), data, size, out obtained) || obtained.ToInt64() != size)
      throw new InvalidOperationException("Track read unavailable");
    return data;
  }

  private void Attach(int id) {
    Dispose();
    processId = id;
    using (var target = System.Diagnostics.Process.GetProcessById(id)) {
      if (!String.Equals(target.ProcessName, "QQMusic", StringComparison.OrdinalIgnoreCase)) return;
      // Windows PowerShell's .NET Framework module list omits this WOW64 player.
      var snapshot = CreateToolhelp32Snapshot(0x18, id); // SNAPMODULE | SNAPMODULE32
      if (snapshot == new IntPtr(-1)) { processId = 0; return; }
      try {
        var entry = new ModuleEntry { Size = (uint)Marshal.SizeOf(typeof(ModuleEntry)) };
        bool available = Module32FirstW(snapshot, ref entry);
        for (int i = 0; available && i < 512; i++, available = Module32NextW(snapshot, ref entry)) {
          if (!String.Equals(entry.Name, "QQMusic.dll", StringComparison.OrdinalIgnoreCase)) continue;
          if (entry.Length < 4096 || entry.Length > 32 * 1024 * 1024) return;
          process = OpenProcess(0x0010, false, id); // PROCESS_VM_READ only
          if (process != IntPtr.Zero) trackAddress = Locate(ReadBytes, entry.Base.ToInt64(), (int)entry.Length);
          return;
        }
      } finally {
        CloseHandle(snapshot);
      }
      processId = 0; // The player can publish its session before its module loads.
    }
  }

  internal static long Locate(Func<long, int, byte[]> read, long module, int size) {
    var header = read(module, 4096);
    int pe = BitConverter.ToInt32(header, 0x3C);
    if (header[0] != 'M' || header[1] != 'Z' || pe < 0x40 || pe > 2048 ||
        BitConverter.ToUInt32(header, pe) != 0x4550 || BitConverter.ToUInt16(header, pe + 4) != 0x14C ||
        BitConverter.ToUInt16(header, pe + 24) != 0x10B || BitConverter.ToInt32(header, pe + 80) != size) return 0;
    int count = BitConverter.ToUInt16(header, pe + 6);
    int sections = pe + 24 + BitConverter.ToUInt16(header, pe + 20);
    if (count < 1 || count > 32 || sections + count * 40 > header.Length) return 0;
    long code = 0, data = 0;
    int codeSize = 0, dataSize = 0;
    for (int i = 0; i < count; i++) {
      int at = sections + i * 40;
      int length = BitConverter.ToInt32(header, at + 8), rva = BitConverter.ToInt32(header, at + 12);
      if (rva < 4096 || length < 1 || rva > size - length) return 0;
      string name = Encoding.ASCII.GetString(header, at, 8).TrimEnd('\0');
      uint flags = BitConverter.ToUInt32(header, at + 36);
      if (name == ".text" && (flags & 0x20000000) != 0) { code = module + rva; codeSize = length; }
      if (name == ".data" && (flags & 0x80000000) != 0) { data = module + rva; dataSize = length; }
    }
    if (code == 0 || data == 0 || codeSize > 32 * 1024 * 1024) return 0;
    var bytes = read(code, codeSize);
    long found = 0;
    for (int at = 0; at <= bytes.Length - 80; at++) {
      if (bytes[at] != 0xA3 || bytes[at + 5] != 0xC7 || bytes[at + 6] != 0x05 || bytes[at + 15] != 0xA2) continue;
      long record = BitConverter.ToUInt32(bytes, at + 16);
      if (record < data || record > data + dataSize - 0x74) continue;
      bool valid = true;
      for (int field = 0; field < 4; field++) {
        int p = at + field * 20;
        long text = record + field * 24;
        // Four consecutive MSVC strings: length = 0, capacity = 15, text[0] = 0.
        if (bytes[p] != 0xA3 || BitConverter.ToUInt32(bytes, p + 1) != text + 16 ||
            bytes[p + 5] != 0xC7 || bytes[p + 6] != 0x05 || BitConverter.ToUInt32(bytes, p + 7) != text + 20 ||
            BitConverter.ToUInt32(bytes, p + 11) != 15 || bytes[p + 15] != 0xA2 ||
            BitConverter.ToUInt32(bytes, p + 16) != text) { valid = false; break; }
      }
      if (!valid) continue;
      if (found != 0) return 0;
      found = record;
    }
    return found;
  }

  private static string ReadText(Func<long, int, byte[]> read, byte[] record, int offset) {
    uint length = BitConverter.ToUInt32(record, offset + 16), capacity = BitConverter.ToUInt32(record, offset + 20);
    if (length == 0 || length > 1024 || capacity < 15 || capacity < length || capacity > 1024 * 1024) return null;
    var bytes = capacity == 15 ? record : read(BitConverter.ToUInt32(record, offset), (int)length);
    return new UTF8Encoding(false, true).GetString(bytes, capacity == 15 ? offset : 0, (int)length);
  }

  internal static QQNativeTrack ReadSnapshot(Func<long, int, byte[]> read, long address) {
    var before = read(address, 0x74);
    uint id = BitConverter.ToUInt32(before, 0x60), duration = BitConverter.ToUInt32(before, 0x68);
    if (id == 0 || duration == 0 || duration > 86400000) return null;
    string title = ReadText(read, before, 0), artist = ReadText(read, before, 0x18);
    if (String.IsNullOrEmpty(title) || String.IsNullOrEmpty(artist)) return null;
    var after = read(address, 0x74);
    // The progress/status fields may advance, but identity must stay unchanged.
    for (int i = 0; i < 0x6C; i++) if (before[i] != after[i]) return null;
    if (title != ReadText(read, after, 0) || artist != ReadText(read, after, 0x18)) return null;
    return new QQNativeTrack { Title = title, Artist = artist, SongId = id, DurationMs = duration };
  }

  public QQNativeTrack Read(int id) {
    try {
      if (id != processId) Attach(id);
      return trackAddress == 0 ? null : ReadSnapshot(ReadBytes, trackAddress);
    } catch { return null; }
  }
}
`;

module.exports = { QQ_NATIVE_TRACK_SOURCE };
