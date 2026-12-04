'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { KUGOU_NATIVE_PLAYER_SOURCE } = require('../../src/music/kugou-native-player-source');
const { createScratchDirectory } = require('../helpers/scratch-directory');

test('KuGou native reader validates synthetic code and rejects mixed playback snapshots', { skip: process.platform !== 'win32' }, (t) => {
  const fixture = String.raw`
public static class KugouNativeFixture {
  private const long Module = 0x100000;
  private const int Manager = 0x10000, Player = 0x10400, Engine = 0x10800;
  private const int Playback = 0x10C00, Info = 0x11000, Observer = 0x11400;
  private const int Hub = 0x12000, Controller = 0x12C00;
  private const int Queue = 0x13000, ProviderRef = 0x13400, Provider = 0x13800, Store = 0x13C00;
  private const int ListHead = 0x14000, ListNode = 0x14400, Playlist = 0x14800, Items = 0x14C00;
  private const int ItemHead = 0x15000, ItemNode = 0x15400, Record = 0x15800, Name = 0x15C00;
  private const int RecentQueue = 0x16000, RecentItems = 0x16400, RecentHead = 0x16800, RecentNode = 0x16C00, RecentEntry = 0x17000;
  private static byte[] memory;
  private static int change;
  private static byte[] Read(long address, int size) {
    int offset = checked((int)(address - Module));
    if (offset < 0 || size < 1 || offset + size > memory.Length) throw new Exception("Read outside synthetic memory");
    var result = new byte[size];
    Array.Copy(memory, offset, result, 0, size);
    if (offset == Observer + 0x10 && size == 16) {
      if (change == 1) Put(Observer + 0x10, BitConverter.GetBytes(2));
      if (change == 2) Pointer(Engine + 0xE0, Playback + 0x100);
      if (change == 3) Pointer(Manager + 0x38, Observer);
      if (change == 4) Put(Engine + 0x250, BitConverter.GetBytes(10000L));
      if (change == 5) memory[Record + 0x38] = 0x22;
    }
    return result;
  }
  private static void Put(int offset, byte[] value) { value.CopyTo(memory, offset); }
  private static void Pointer(int offset, int target) { Put(offset, BitConverter.GetBytes(Module + target)); }
  private static void Pattern(int offset, string pattern) {
    var tokens = pattern.Split(' ');
    for (int i = 0; i < tokens.Length; i++) memory[offset + i] = tokens[i] == "?" ? (byte)0 : Convert.ToByte(tokens[i], 16);
  }
  private static void ManagerCode(int offset, int target) {
    Pattern(offset, KugouNativePlayer.ManagerPattern);
    Put(offset + 3, BitConverter.GetBytes(target - offset - 7));
  }
  private static void Section(int offset, string name, int rva, uint flags) {
    Put(offset, Encoding.ASCII.GetBytes(name));
    Put(offset + 8, BitConverter.GetBytes(0x1000));
    Put(offset + 12, BitConverter.GetBytes(rva));
    Put(offset + 36, BitConverter.GetBytes(flags));
  }
  private static void Initialize() {
    memory = new byte[0x17400];
    change = 0;
    Put(0, BitConverter.GetBytes((ushort)0x5A4D));
    Put(0x3C, BitConverter.GetBytes(0x80));
    Put(0x80, BitConverter.GetBytes(0x4550));
    Put(0x84, BitConverter.GetBytes((ushort)0x8664));
    Put(0x86, BitConverter.GetBytes((ushort)2));
    Put(0x94, BitConverter.GetBytes((ushort)0xF0));
    Put(0x98, BitConverter.GetBytes((ushort)0x20B));
    Section(0x188, ".text", 0x1000, 0x60000020);
    Section(0x1B0, ".data", 0x2000, 0xC0000040);
    ManagerCode(0x1000, 0x2100);
    Pointer(0x2100, Manager);
    Pointer(Manager + 0x18, Player);
    Pointer(Manager + 0x30, Observer);
    Pointer(Observer, 0x2200);
    Pointer(0x2258, 0x1200);
    Pattern(0x1200, KugouNativePlayer.ProgressPattern);
    Pointer(Player, 0xA200);
    Pointer(0xA2A0, 0x9100);
    Pattern(0x9100, "48 8B 49 48 E9");
    Put(0x9105, BitConverter.GetBytes(0x9200 - 0x9109));
    Pattern(0x9200, KugouNativePlayer.InfoPattern);
    Pointer(Player + 0x48, Engine);
    Pointer(Engine + 0xE0, Playback);
    Pointer(Playback + 0x70, Info);
    Put(Observer + 0x10, BitConverter.GetBytes(1));
    Put(Observer + 0x18, BitConverter.GetBytes(12345678L));
    Put(Info + 0x18, BitConverter.GetBytes(1812345678L));
  }
  private static void InitializeTrack() {
    Pointer(Manager + 0x40, Hub);
    Pointer(Hub + 0x70, Controller);
    Put(Controller + 0x68, BitConverter.GetBytes(12));
    Put(Controller + 0x6C, BitConverter.GetBytes(4));
    Pointer(Controller + 0x70, Queue);
    Pointer(Queue, 0x2400);
    Pointer(0x2538, 0x149DCB8);
    Pointer(Queue + 0x80, 0xC50E4);
    Pointer(Queue + 0x88, ProviderRef);
    Pointer(ProviderRef, Provider);
    Pointer(Provider, Store);
    Pointer(Store + 0xC0, Store + 0x100);
    Pointer(Store + 0x140, ListHead);
    Pointer(ListHead + 8, ListNode);
    memory[ListHead + 0x19] = 1;
    Put(ListNode + 0x20, BitConverter.GetBytes(4));
    Pointer(ListNode + 0x28, Playlist);
    Pointer(ListNode, ListHead);
    Pointer(ListNode + 0x10, ListHead);
    Pointer(Playlist + 0x38, Items);
    Pointer(Items + 8, ItemHead);
    Put(ItemHead + 0xD0, BitConverter.GetBytes((Module + ItemNode + 0xD0) | 1L));
    Pointer(ItemNode, Record);
    Put(Record, BitConverter.GetBytes(12));
    for (int i = 0; i < 16; i++) memory[Record + 0x38 + i] = 0x11;
    Pointer(Record + 0x10, Name);
    Put(Record + 0x20, BitConverter.GetBytes(17L));
    Put(Record + 0x28, BitConverter.GetBytes(23L));
    Put(Name, Encoding.Unicode.GetBytes("Artist - Song.mp3\0"));
  }
  private static void Check(bool value, string message) { if (!value) throw new Exception(message); }
  private static void RecentTrack() {
    Pointer(Hub + 0x110, 0x12400);
    Pointer(0x12440, Queue);
    Pointer(Queue + 0x10, Provider);
    Pointer(Provider + 0x40, Store + 0x100);
    Pointer(0x2538, 0xF26A88);
    Put(ListNode + 0x20, BitConverter.GetBytes(0));
    Pointer(Controller + 0x70, RecentQueue);
    Put(Controller + 0x68, BitConverter.GetBytes(77));
    Pointer(RecentQueue, 0x2600);
    Pointer(0x2738, 0xF720DC);
    Pointer(RecentQueue + 0x28, 0x12800);
    Pointer(0x12848, Store);
    Pointer(Store + 0x38, RecentItems);
    Pointer(RecentItems + 8, RecentHead);
    Pointer(RecentHead + 0x10, RecentNode + 0x10);
    Pointer(RecentNode, RecentEntry);
    Put(RecentEntry, BitConverter.GetBytes(77));
    Put(RecentEntry + 4, BitConverter.GetBytes(6));
    Put(RecentEntry + 0xC, BitConverter.GetBytes(12));
  }
  private static KugouNativeSnapshot Snapshot(bool trackLayout = false) {
    return KugouNativePlayer.ReadSnapshot(Read, Module + 0x2100, Module, 0x4000, Module + 0x8000, 0x4000, trackLayout);
  }
  private static long Located() { bool trackLayout; return KugouNativePlayer.Locate(Read, Module, 0x4000, out trackLayout); }
  public static void Run() {
    Initialize();
    Check(Located() == Module + 0x2100, "Unique manager was not located");
    var sample = Snapshot();
    Check(sample.PositionMs == 1234.5678 && sample.DurationMs == 181234.5678 && sample.SampledAt > 0, "Fractional clock lost");
    Put(Observer + 0x18, BitConverter.GetBytes(5000000L));
    Check(Snapshot().PositionMs == 500, "Seek did not update");
    Put(Observer + 0x18, BitConverter.GetBytes(1812345679L));
    Check(Snapshot() == null, "Position beyond duration accepted");
    Initialize();
    Put(Info + 0x18, BitConverter.GetBytes(0L));
    Check(Snapshot() == null, "Missing duration accepted");
    for (int i = 1; i <= 4; i++) {
      Initialize(); change = i;
      Check(Snapshot() == null, "Mixed playback accepted: " + i);
    }
    Initialize(); memory[0x1200] = 0;
    Check(Snapshot() == null, "Unverified progress callback accepted");
    Initialize(); memory[0x9200] = 0;
    Check(Snapshot() == null, "Unverified media layout accepted");
    Initialize(); Pointer(0x2258, 0x4000);
    Check(Snapshot() == null, "Callback outside player module accepted");
    Initialize(); memory[0x1000] = 0;
    Check(Located() == 0, "Missing manager signature accepted");
    Initialize(); ManagerCode(0x1100, 0x2100);
    Check(Located() == 0, "Ambiguous manager signature accepted");
    Initialize(); ManagerCode(0x1000, 0x3100);
    Check(Located() == 0, "Manager outside data section accepted");
    Initialize(); Put(0x1B0 + 12, BitConverter.GetBytes(Int32.MaxValue));
    Check(Located() == 0, "Section outside module accepted");
    Initialize(); InitializeTrack();
    var track = Snapshot(true);
    Check(track.SourceTrackId == new string('1', 32) && track.TrackCaption == "Artist - Song", "Selected track identity lost");
    Check(Snapshot().SourceTrackId == null, "Unverified build used playlist layout");
    change = 5;
    Check(Snapshot(true) == null, "Track changed while reading its clock");
    Initialize(); InitializeTrack();
    Put(Controller + 0x6C, BitConverter.GetBytes(5));
    Check(Snapshot(true).SourceTrackId == null, "Missing selected playlist guessed a song");
    Initialize(); InitializeTrack();
    Put(Record, BitConverter.GetBytes(11));
    Pointer(ItemNode + 0xE0, ItemNode + 0xD0);
    Check(Snapshot(true).SourceTrackId == null, "Cyclic song tree did not terminate");
    Initialize(); InitializeTrack();
    Pointer(Queue + 0x80, 0xC50E5);
    Check(Snapshot(true).SourceTrackId == null, "Different playlist provider accepted");
    Initialize(); InitializeTrack(); RecentTrack();
    Check(Snapshot(true).SourceTrackId == new string('1', 32), "Recent display row did not resolve its playing song");
    Put(RecentEntry + 4, BitConverter.GetBytes(7));
    Check(Snapshot(true).SourceTrackId == null, "Unknown recent row type guessed a song");
    // An invalid PID exercises attachment failure without opening any process.
    int acquisitionFailures = 0;
    EventHandler<System.Runtime.ExceptionServices.FirstChanceExceptionEventArgs> onFailure = (sender, args) => {
      if (args.Exception is ArgumentException) acquisitionFailures++;
    };
    AppDomain.CurrentDomain.FirstChanceException += onFailure;
    try {
      using (var reader = new KugouNativePlayer()) {
        Check(reader.Read(-1) == null, "Failed attachment returned a clock");
        int firstFailures = acquisitionFailures;
        reader.Read(-1);
        Check(firstFailures > 0 && acquisitionFailures > firstFailures, "Failed same-process attachment was not retried");
      }
    } finally { AppDomain.CurrentDomain.FirstChanceException -= onFailure; }
    Console.WriteLine("native fixture passed");
  }
}
`;
  const source = 'using System; using System.Text; using System.Linq; using System.Runtime.InteropServices;\n' +
    KUGOU_NATIVE_PLAYER_SOURCE + fixture;
  const scriptPath = path.join(createScratchDirectory('kugou-native-', t), 'reader.ps1');
  fs.writeFileSync(scriptPath, "\ufeff$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n" + source + "\n'@\n[KugouNativeFixture]::Run()\n");
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptPath], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /native fixture passed/);
});
