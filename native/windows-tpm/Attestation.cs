using System;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Microsoft.Win32.SafeHandles;

namespace Lira.WindowsTpm {
  internal static class Attestation {
    internal static string EndorsementCertificate(SafeNCryptProviderHandle provider) {
      // Restrict certificate selection to the PCP's RSA manufacturer NV store
      // and the provider's actual EK public key. Trust roots belong to the server.
      byte[] ek = Cng.Property(provider, "PCP_RSA_EKPUB", 1024, DeviceKey.NoEvidence);
      if (ek.Length != 283) throw new TpmError(DeviceKey.NoEvidence);
      string modulus = DeviceKey.ReadModulus(ek, ek.Length);
      IntPtr handle;
      int size;
      Cng.Check(Cng.GetCertStore(provider, "PCP_RSA_EKNVCERT", out handle, IntPtr.Size, out size, 0),
        DeviceKey.NoEvidence);
      if (handle == IntPtr.Zero) throw new TpmError(DeviceKey.NoEvidence);
      try {
        if (size != IntPtr.Size) throw new TpmError(DeviceKey.NoEvidence);
        using (var store = new X509Store(handle)) {
          foreach (var certificate in store.Certificates) using (certificate) {
            using (var rsa = certificate.GetRSAPublicKey()) {
              if (rsa == null || rsa.KeySize != 2048) continue;
              var pub = rsa.ExportParameters(false);
              if (Convert.ToBase64String(pub.Modulus) != modulus || Convert.ToBase64String(pub.Exponent) != "AQAB")
                continue;
              byte[] der = certificate.RawData;
              if (der.Length <= 8192) return Convert.ToBase64String(der);
            }
          }
        }
      } finally { Cng.CertCloseStore(handle, 0); }
      throw new TpmError(DeviceKey.NoEvidence);
    }

    static uint U32(byte[] bytes, int index) {
      return ((uint)bytes[index] << 24) | ((uint)bytes[index + 1] << 16) |
        ((uint)bytes[index + 2] << 8) | bytes[index + 3];
    }

    internal static string PublicArea(SafeNCryptProviderHandle provider, SafeNCryptKeyHandle ak) {
      // PCP_TPM12_IDBINDING is creation-handle-only. Reopen the same AK after
      // interruption using the single public TPM2_ReadPublic command, through
      // the provider's own TBS context. Neither handle comes from the caller.
      byte[] context = Cng.Property(provider, "PCP_PLATFORMHANDLE", IntPtr.Size, DeviceKey.NoEvidence);
      byte[] keyHandle = Cng.Property(ak, "PCP_PLATFORMHANDLE", 4, DeviceKey.NoEvidence);
      if ((context.Length != 4 && context.Length != 8) || keyHandle.Length != 4)
        throw new TpmError(DeviceKey.NoEvidence);
      var tbs = context.Length == 4 ? new IntPtr((long)BitConverter.ToUInt32(context, 0)) :
        new IntPtr(BitConverter.ToInt64(context, 0));
      var command = new byte[] { 0x80, 1, 0, 0, 0, 14, 0, 0, 1, 0x73, keyHandle[3], keyHandle[2], keyHandle[1], keyHandle[0] };
      var response = new byte[2048];
      int length = response.Length;
      Cng.Check(Cng.Tbsip_Submit_Command(tbs, 0, 200, command, command.Length, response, ref length), DeviceKey.NoEvidence);
      if (length < 10 || length > response.Length || response[0] != 0x80 || response[1] != 1 ||
          U32(response, 2) != length) throw new TpmError(DeviceKey.NoEvidence);
      uint rc = U32(response, 6);
      if (rc != 0) Cng.Check(0x80280000 | rc, DeviceKey.NoEvidence);
      if (length < 12) throw new TpmError(DeviceKey.NoEvidence);
      int size = response[10] * 256 + response[11];
      if (size == 0 || size > 1024 || size + 12 > length) throw new TpmError(DeviceKey.NoEvidence);
      return Convert.ToBase64String(response, 12, size); // TPMT_PUBLIC without TPM2B length
    }

    internal static string Prove(SafeNCryptKeyHandle key, SafeNCryptKeyHandle ak, byte[] nonce, byte[] credential) {
      var claim = new byte[4096];
      int written;
      var data = GCHandle.Alloc(nonce, GCHandleType.Pinned);
      try {
        var buffer = new Cng.Buffer { Size = nonce.Length, Type = 49, Data = data.AddrOfPinnedObject() };
        var parameter = GCHandle.Alloc(buffer, GCHandleType.Pinned);
        try {
          var list = new Cng.BufferDesc { Count = 1, Buffers = parameter.AddrOfPinnedObject() };
          Cng.Check(Cng.NCryptCreateClaim(key, ak, 0x102, ref list, claim, claim.Length, out written, 0),
            DeviceKey.NoEvidence); // NCRYPT_CLAIM_WEB_AUTH_SUBJECT_ONLY
        } finally { parameter.Free(); }
      } finally { data.Free(); }
      if (written < 24 || written > claim.Length) throw new TpmError(DeviceKey.NoEvidence);
      const string property = "PCP_TPM12_IDACTIVATION"; // PCP also uses this on TPM 2.0
      Cng.Check(Cng.NCryptSetProperty(ak, property, credential, credential.Length, 0), "DEVICE_ATTESTATION_INVALID");
      var secret = new byte[32];
      try {
        int size;
        Cng.Check(Cng.NCryptGetProperty(ak, property, secret, secret.Length, out size, Cng.Silent),
          "DEVICE_ATTESTATION_INVALID");
        if (size != secret.Length) throw new TpmError("DEVICE_ATTESTATION_INVALID");
        return Convert.ToBase64String(claim, 0, written) + " " + Convert.ToBase64String(secret);
      } finally { Array.Clear(secret, 0, secret.Length); }
    }
  }
}
