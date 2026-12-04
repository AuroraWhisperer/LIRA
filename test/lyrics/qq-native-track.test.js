'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { QQ_NATIVE_TRACK_SOURCE } = require('../../src/music/qq-native-track-source');
const { createScratchDirectory } = require('../helpers/scratch-directory');

test('QQ native identity rejects incompatible layouts and torn track snapshots', { skip: process.platform !== 'win32' }, (t) => {
  const fixture = String.raw`
public static class QQNativeFixture {
  private const long Module = 0x100000;
  private const int Record = 0x2100;
  private static byte[] memory;
  private static int change;
  private static void Put(int offset, uint value) { BitConverter.GetBytes(value).CopyTo(memory, offset); }
  private static byte[] Read(long address, int size) {
    int offset = checked((int)(address - Module));
    if (offset < 0 || size < 1 || offset > memory.Length - size) throw new Exception("Read outside fixture");
    var bytes = new byte[size];
    Array.Copy(memory, offset, bytes, 0, size);
    if (offset == Record && change == 1) { Put(Record + 0x60, 456); change = 0; }
    if (offset == 0x3000 && change == 2) { memory[offset] = (byte)'X'; change = 0; }
    return bytes;
  }
  private static void Initializers(int at, int record) {
    for (int i = 0; i < 4; i++) {
      int p = at + i * 20;
      uint text = (uint)(Module + record + i * 24);
      memory[p] = 0xA3; Put(p + 1, text + 16);
      memory[p + 5] = 0xC7; memory[p + 6] = 0x05;
      Put(p + 7, text + 20); Put(p + 11, 15);
      memory[p + 15] = 0xA2; Put(p + 16, text);
    }
  }
  private static void Text(int at, string value) {
    Encoding.UTF8.GetBytes(value).CopyTo(memory, at);
    Put(at + 16, (uint)Encoding.UTF8.GetByteCount(value)); Put(at + 20, 15);
  }
  private static void Initialize() {
    memory = new byte[0x4000]; change = 0;
    memory[0] = (byte)'M'; memory[1] = (byte)'Z'; Put(0x3C, 0x80);
    Put(0x80, 0x4550); Put(0x84, 0x0002014C); Put(0x94, 0xE0);
    Put(0x98, 0x10B); Put(0xD0, (uint)memory.Length);
    Encoding.ASCII.GetBytes(".text").CopyTo(memory, 0x178);
    Put(0x180, 0x1000); Put(0x184, 0x1000); Put(0x19C, 0x60000020);
    Encoding.ASCII.GetBytes(".data").CopyTo(memory, 0x1A0);
    Put(0x1A8, 0x2000); Put(0x1AC, 0x2000); Put(0x1C4, 0xC0000040);
    Initializers(0x1100, Record);
    Text(Record, "Song"); Text(Record + 24, "Artist");
    Put(Record + 0x60, 123); Put(Record + 0x68, 180000);
  }
  private static void Check(bool value, string message) { if (!value) throw new Exception(message); }
  private static long Locate() { return QQNativeTrackReader.Locate(Read, Module, memory.Length); }
  private static QQNativeTrack Snapshot() { return QQNativeTrackReader.ReadSnapshot(Read, Module + Record); }
  public static void Run() {
    Initialize();
    Check(Locate() == Module + Record, "Unique current-track record not found");
    var track = Snapshot();
    Check(track.SongId == 123 && track.Title == "Song" && track.Artist == "Artist" && track.DurationMs == 180000, "Wrong identity");
    Put(Record + 0x6C, 10000);
    Check(Snapshot().SongId == 123, "Progress must not alter identity");
    Initialize(); Initializers(0x1200, 0x2200);
    Check(Locate() == 0, "Ambiguous layout accepted");
    Initialize(); memory[0x1100 + 60] = 0;
    Check(Locate() == 0, "Incomplete string layout accepted");
    Initialize(); Initializers(0x1100, 0x3FF0);
    Check(Locate() == 0, "Record outside data section accepted");
    Initialize(); Put(0x1A8, 0x4000);
    Check(Locate() == 0, "Section outside module accepted");
    Initialize(); Put(0x84, 0x00028664);
    Check(Locate() == 0, "Unverified architecture accepted");
    Initialize(); Put(Record + 0x60, 0);
    Check(Snapshot() == null, "Local file without catalog ID accepted");
    Initialize(); Put(Record + 16, 10000);
    Check(Snapshot() == null, "Unbounded title accepted");
    Initialize(); change = 1;
    Check(Snapshot() == null, "ID changed during read");
    Initialize();
    byte[] name = Encoding.UTF8.GetBytes("A longer synthetic title");
    name.CopyTo(memory, 0x3000); Put(Record, (uint)(Module + 0x3000));
    Put(Record + 16, (uint)name.Length); Put(Record + 20, 31);
    Check(Snapshot().Title == "A longer synthetic title", "Heap string not read");
    change = 2;
    Check(Snapshot() == null, "Same-size title mutation accepted");
    Console.WriteLine("native fixture passed");
  }
}
`;
  const source = 'using System; using System.Text; using System.Runtime.InteropServices;\n' + QQ_NATIVE_TRACK_SOURCE + fixture;
  const scriptPath = path.join(createScratchDirectory('qq-native-', t), 'reader.ps1');
  fs.writeFileSync(scriptPath, "\ufeff$ErrorActionPreference = 'Stop'\nAdd-Type -TypeDefinition @'\n" + source + "\n'@\n[QQNativeFixture]::Run()\n");
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptPath], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /native fixture passed/);
});
