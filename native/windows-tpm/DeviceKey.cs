using System;
using System.Linq;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace Lira.WindowsTpm {
  public static class DeviceKey {
    internal const int Signing = 1, Identity = 8;
    internal const string NoEvidence = "DEVICE_ATTESTATION_UNAVAILABLE";

    static SafeNCryptKeyHandle Open(SafeNCryptProviderHandle provider, string name) {
      SafeNCryptKeyHandle key;
      uint status = Cng.NCryptOpenKey(provider, out key, name, 0, Cng.Silent);
      if (status == 0) return key;
      if (key != null) key.Dispose();
      if (status == Cng.Missing) return null;
      Cng.Check(status);
      return null;
    }

    internal static SafeNCryptKeyHandle OpenOrCreate(SafeNCryptProviderHandle provider, string name, int usage) {
      var key = Open(provider, name);
      if (key != null) return key;
      // No machine or overwrite flag. An interrupted enrollment keeps its candidate.
      uint status = Cng.NCryptCreatePersistedKey(provider, out key, "RSA", name, 0, 0);
      try {
        if (status != Cng.Exists) {
          Cng.Check(status);
          Cng.Set(key, "Length", BitConverter.GetBytes(2048));
          Cng.Set(key, "PCP_KEY_USAGE_POLICY", BitConverter.GetBytes(usage));
          if (usage == Identity) {
            Cng.Set(key, "PCP_RSA_SCHEME", BitConverter.GetBytes(0x14), NoEvidence); // TPM_ALG_RSASSA
            Cng.Set(key, "PCP_RSA_SCHEME_HASH_ALG", BitConverter.GetBytes(0x0b), NoEvidence);
          }
          status = Cng.NCryptFinalizeKey(key, Cng.Silent);
          if (status != Cng.Exists) {
            Cng.Check(status);
            var created = key;
            key = null;
            return created;
          }
        }
      } finally { if (key != null) key.Dispose(); }
      // One competing creator may have finalized the name. Never retry creation.
      key = Open(provider, name);
      if (key == null) throw new TpmError("DEVICE_KEY_BUSY");
      return key;
    }

    internal static void CheckPolicy(SafeNCryptKeyHandle key, int usage) {
      byte[] policy = Cng.Property(key, "PCP_KEY_USAGE_POLICY", 4);
      byte[] export = Cng.Property(key, "PCP_EXPORT_ALLOWED", 4);
      if (policy.Length != 4 || BitConverter.ToUInt32(policy, 0) != usage ||
          (export.Length != 1 && export.Length != 4) || export.Any(b => b != 0))
        throw new TpmError("DEVICE_KEY_CORRUPT");
    }

    internal static string ReadModulus(byte[] blob, int length) {
      // BCRYPT_RSAPUBLIC_BLOB, RSA-2048 and exponent 65537.
      if (length != 283 || BitConverter.ToUInt32(blob, 0) != 0x31415352 ||
          BitConverter.ToUInt32(blob, 4) != 2048 || BitConverter.ToUInt32(blob, 8) != 3 ||
          BitConverter.ToUInt32(blob, 12) != 256 || BitConverter.ToUInt64(blob, 16) != 0 ||
          blob[24] != 1 || blob[25] != 0 || blob[26] != 1) throw new TpmError("DEVICE_KEY_CORRUPT");
      return Convert.ToBase64String(blob, 27, 256);
    }

    static string PublicModulus(SafeNCryptKeyHandle key) {
      var blob = new byte[283];
      int written;
      Cng.Check(Cng.NCryptExportKey(key, IntPtr.Zero, "RSAPUBLICBLOB", IntPtr.Zero, blob, blob.Length,
        out written, Cng.Silent));
      return ReadModulus(blob, written);
    }

    static string Sign(SafeNCryptKeyHandle key, byte[] digest) {
      var signature = new byte[256];
      var padding = new Cng.Pkcs1Padding { Algorithm = "SHA256" };
      int written;
      Cng.Check(Cng.NCryptSignHash(key, ref padding, digest, digest.Length, signature, signature.Length,
        out written, Cng.Silent | 2)); // NCRYPT_PAD_PKCS1_FLAG
      if (written != signature.Length) throw new TpmError("DEVICE_KEY_CORRUPT");
      return Convert.ToBase64String(signature);
    }

    static byte[] Input(string value, int size) {
      if (value.Length != 4 * ((size + 2) / 3)) throw new TpmError("DEVICE_KEY_INPUT_INVALID");
      byte[] bytes = Convert.FromBase64String(value);
      if (bytes.Length != size || Convert.ToBase64String(bytes) != value) throw new TpmError("DEVICE_KEY_INPUT_INVALID");
      return bytes;
    }

    public static string Invoke(string[] args) {
      try {
        if (args == null || args.Length < 2 || !Regex.IsMatch(args[1], @"\ALIRA\.Login\.v1\.[a-f0-9]{64}\z"))
          throw new TpmError("DEVICE_KEY_INPUT_INVALID");
        string op = args[0], name = args[1];
        int count;
        switch (op) {
          case "open": case "prepare": count = 2; break;
          case "material": count = 3; break;
          case "sign": count = 4; break;
          case "attest": count = 5; break;
          default: throw new TpmError("DEVICE_KEY_INPUT_INVALID");
        }
        if (args.Length != count) throw new TpmError("DEVICE_KEY_INPUT_INVALID");
        if (count >= 3) Input(args[2], 256);
        byte[] digest = count >= 4 ? Input(args[3], 32) : null;
        byte[] credential = count == 5 ? Input(args[4], 328) : null;
        if (credential != null && (credential[0] != 0 || credential[1] != 68 || credential[2] != 0 ||
            credential[3] != 32 || credential[70] != 1 || credential[71] != 0))
          throw new TpmError("DEVICE_KEY_INPUT_INVALID");

        Cng.DeviceInfo info;
        uint status = Cng.Tbsi_GetDeviceInfo(16, out info);
        if (status == 0x8028400f) throw new TpmError("DEVICE_HARDWARE_UNSUPPORTED");
        Cng.Check(status);
        if (info.TpmVersion == 1 || info.InterfaceType == 4) throw new TpmError("DEVICE_HARDWARE_UNSUPPORTED");
        if (info.TpmVersion != 2) throw new TpmError("DEVICE_KEY_UNAVAILABLE");
        SafeNCryptProviderHandle provider;
        Cng.Check(Cng.NCryptOpenStorageProvider(out provider, "Microsoft Platform Crypto Provider", 0));
        using (provider) {
          // Read the manufacturer EK before creating any key on the explicit enrollment path.
          string ek = op == "prepare" ? Attestation.EndorsementCertificate(provider) : null;
          using (var key = op == "prepare" ? OpenOrCreate(provider, name, Signing) : Open(provider, name)) {
            if (key == null) {
              if (op == "open") return "OK missing";
              throw new TpmError("DEVICE_KEY_MISSING");
            }
            CheckPolicy(key, Signing);
            string modulus = PublicModulus(key);
            if (count >= 3 && args[2] != modulus) throw new TpmError("DEVICE_KEY_MISMATCH");
            if (op == "open") return "OK " + modulus;
            if (op == "sign") return "OK " + Sign(key, digest);
            bool prove = op == "attest";
            if (!prove && ek == null) ek = Attestation.EndorsementCertificate(provider);
            using (var ak = prove ? Open(provider, name + ".AK") : OpenOrCreate(provider, name + ".AK", Identity)) {
              if (ak == null) throw new TpmError(NoEvidence);
              CheckPolicy(ak, Identity);
              if (prove) return "OK " + Attestation.Prove(key, ak, digest, credential);
              string material = ek + " " + Attestation.PublicArea(provider, ak);
              return "OK " + (op == "prepare" ? modulus + " " : "") + material;
            }
          }
        }
      } catch (TpmError e) { return "ERR " + e.Message; }
        catch (FormatException) { return "ERR DEVICE_KEY_INPUT_INVALID"; }
        catch (EntryPointNotFoundException) { return "ERR DEVICE_ATTESTATION_UNAVAILABLE"; }
        catch (Exception) { return "ERR DEVICE_KEY_UNAVAILABLE"; }
    }
  }
}
