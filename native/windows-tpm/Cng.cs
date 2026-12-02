using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace Lira.WindowsTpm {
  internal sealed class TpmError : Exception {
    internal TpmError(string code) : base(code) {}
  }

  internal static class Cng {
    internal const uint Silent = 0x40;
    internal const uint Missing = 0x80090016; // NTE_BAD_KEYSET from NCryptOpenKey only
    internal const uint Exists = 0x8009000f;

    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern uint NCryptOpenStorageProvider(out SafeNCryptProviderHandle provider, string name, uint flags);
    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern uint NCryptOpenKey(SafeNCryptProviderHandle provider, out SafeNCryptKeyHandle key,
      string name, uint legacySpec, uint flags);
    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern uint NCryptCreatePersistedKey(SafeNCryptProviderHandle provider, out SafeNCryptKeyHandle key,
      string algorithm, string name, uint legacySpec, uint flags);
    [DllImport("ncrypt.dll")]
    internal static extern uint NCryptFinalizeKey(SafeNCryptKeyHandle key, uint flags);
    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern uint NCryptGetProperty(SafeNCryptHandle handle, string name, [Out] byte[] bytes,
      int capacity, out int written, uint flags);
    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true, EntryPoint = "NCryptGetProperty")]
    internal static extern uint GetCertStore(SafeNCryptProviderHandle handle, string name, out IntPtr store,
      int capacity, out int written, uint flags);
    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern uint NCryptSetProperty(SafeNCryptKeyHandle key, string name, byte[] value, int size, uint flags);
    [DllImport("ncrypt.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    internal static extern uint NCryptExportKey(SafeNCryptKeyHandle key, IntPtr exportKey, string type, IntPtr parameters,
      [Out] byte[] output, int size, out int written, uint flags);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    internal struct Pkcs1Padding { internal string Algorithm; }
    [DllImport("ncrypt.dll")]
    internal static extern uint NCryptSignHash(SafeNCryptKeyHandle key, ref Pkcs1Padding padding, byte[] digest,
      int digestSize, [Out] byte[] signature, int capacity, out int written, uint flags);
    [StructLayout(LayoutKind.Sequential)]
    internal struct Buffer { internal int Size, Type; internal IntPtr Data; }
    [StructLayout(LayoutKind.Sequential)]
    internal struct BufferDesc { internal int Version, Count; internal IntPtr Buffers; }
    [DllImport("ncrypt.dll")]
    internal static extern uint NCryptCreateClaim(SafeNCryptKeyHandle subject, SafeNCryptKeyHandle authority,
      uint type, ref BufferDesc parameters, [Out] byte[] result, int capacity, out int written, uint flags);
    [StructLayout(LayoutKind.Sequential)]
    internal struct DeviceInfo { internal uint Version, TpmVersion, InterfaceType, Revision; }
    [DllImport("tbs.dll")]
    internal static extern uint Tbsi_GetDeviceInfo(int size, out DeviceInfo info);
    [DllImport("tbs.dll")]
    internal static extern uint Tbsip_Submit_Command(IntPtr context, uint locality, uint priority, byte[] command,
      int size, [Out] byte[] response, ref int capacity);
    [DllImport("crypt32.dll")]
    internal static extern bool CertCloseStore(IntPtr store, uint flags);

    internal static void Check(uint status, string fallback = "DEVICE_KEY_UNAVAILABLE") {
      switch (status) {
        case 0: return;
        case 5: case 0x80070005: case 0x80090010: case 0x80090022: case 0x80280921: case 0x80284012:
          throw new TpmError("DEVICE_KEY_ACCESS_DENIED");
        case 0x80280800: case 0x80280801: case 0x80280802: case 0x80280908: case 0x8028090a:
        case 0x80280920: case 0x80280922: case 0x80284009: case 0x8028400a:
          throw new TpmError("DEVICE_KEY_BUSY");
        case 0x80090005: // NTE_BAD_DATA can refer to a rejected credential, not its key.
          throw new TpmError(fallback == "DEVICE_ATTESTATION_INVALID" ? fallback : "DEVICE_KEY_CORRUPT");
        case 0x8009000b: case 0x8009001a: case 0x8028001c: case 0x80280101:
          throw new TpmError("DEVICE_KEY_CORRUPT");
        case 0x80090030: case 0x80280923: case 0x80284008: case 0x80284010:
          throw new TpmError("DEVICE_KEY_UNAVAILABLE");
        case 0x80090029: // NTE_NOT_SUPPORTED on an attestation operation
          throw new TpmError(fallback == "DEVICE_ATTESTATION_INVALID" ? DeviceKey.NoEvidence : fallback);
        default: throw new TpmError(fallback);
      }
    }

    internal static byte[] Property(SafeNCryptHandle handle, string name, int capacity, string fallback = "DEVICE_KEY_UNAVAILABLE") {
      var bytes = new byte[capacity];
      int written;
      Check(NCryptGetProperty(handle, name, bytes, bytes.Length, out written, Silent), fallback);
      if (written <= 0 || written > bytes.Length) throw new TpmError("DEVICE_KEY_CORRUPT");
      Array.Resize(ref bytes, written);
      return bytes;
    }

    internal static void Set(SafeNCryptKeyHandle key, string name, byte[] value, string fallback = "DEVICE_KEY_UNAVAILABLE") {
      Check(NCryptSetProperty(key, name, value, value.Length, 0), fallback);
    }
  }
}
