using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.CoreAudioApi.Interfaces;

internal static class AudioEndpointNames
{
  // NAudio 2.2.1 scans the endpoint's entire property list for each name.
  // Core Audio can read the same key directly, including on a newly opened device.
  public static string Read(string endpointId, PropertyKey key)
  {
    var devices = (IDevices)Activator.CreateInstance(Enumerator)!;
    IDevice? device = null;
    IProperties? properties = null;
    try
    {
      devices.GetDevice(endpointId, out device);
      device.OpenPropertyStore(0, out properties); // STGM_READ
      properties.GetValue(ref key, out var value);
      try { return value.vt == (short)VarEnum.VT_LPWSTR ? (string)value.Value : "Unknown"; }
      finally { PropVariantClear(ref value); }
    }
    finally
    {
      if (properties != null) Marshal.ReleaseComObject(properties);
      if (device != null) Marshal.ReleaseComObject(device);
      Marshal.ReleaseComObject(devices);
    }
  }

  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant value);

  static readonly Type Enumerator = Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"), true)!;

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IDevices
  {
    void EnumAudioEndpoints(int flow, uint state, out IntPtr endpoints);
    void GetDefaultAudioEndpoint(int flow, int role, out IDevice endpoint);
    void GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IDevice endpoint);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IDevice
  {
    void Activate(ref Guid iid, uint context, IntPtr parameters, out IntPtr instance);
    void OpenPropertyStore(uint access, out IProperties properties);
  }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IProperties
  {
    void GetCount(out uint count);
    void GetAt(uint index, out PropertyKey key);
    void GetValue(ref PropertyKey key, out PropVariant value);
  }
}
