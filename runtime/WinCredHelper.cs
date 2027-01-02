using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class WinCredHelper
{
  private const string Target = "gemini:antigravity";
  private const int MaxBlob = 2560;
  private static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(false, true);
  private static readonly Regex EmailPattern = new Regex(
    @"^[A-Za-z0-9.!#$%&'*+=?^_~-]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$",
    RegexOptions.Compiled
  );
  private static readonly Regex UuidPattern = new Regex(
    @"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    RegexOptions.Compiled
  );
  private static readonly Regex JwtSegmentPattern = new Regex(
    @"^[A-Za-z0-9_-]{1,8192}$",
    RegexOptions.Compiled
  );
  private static readonly Regex BgUpdaterArgPattern = new Regex(
    @"(?:^|\s)--bg-updater(?:\s|$)",
    RegexOptions.Compiled | RegexOptions.IgnoreCase
  );
  private static readonly Regex AcpArgPattern = new Regex(
    @"(?:^|\s)acp(?:\s|$)",
    RegexOptions.Compiled | RegexOptions.IgnoreCase
  );

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct Credential
  {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CredWriteW(ref Credential credential, uint flags);

  [DllImport("advapi32.dll", ExactSpelling = true)]
  private static extern void CredFree(IntPtr credential);

  private static int Main(string[] args)
  {
    var writeAttempted = false;
    try
    {
      if (args.Length == 1 && args[0] == "read")
      {
        return HandleRead();
      }
      if (args.Length == 3 && args[0] == "write")
      {
        return HandleWrite(args[1], args[2], ref writeAttempted);
      }
      if (args.Length == 1 && args[0] == "agy-pids")
      {
        return HandleAgyPids();
      }
      Reply("invalid-input", null, null);
      return 0;
    }
    catch (Exception ex)
    {
      var native = ex as Win32Exception;
      Console.Error.WriteLine("credential-helper win32 {0} {1}", ex.GetType().Name,
        native != null ? "win32=" + native.NativeErrorCode.ToString(CultureInfo.InvariantCulture)
                       : "hresult=0x" + ex.HResult.ToString("x8", CultureInfo.InvariantCulture));
      Reply(writeAttempted ? "unknown-result" : "unavailable", null, null);
      return 0;
    }
  }

  private static int HandleRead()
  {
    var bytes = ReadCredential();
    if (bytes == null)
    {
      Reply("not-found", null, null);
      return 0;
    }
    try
    {
      var email = ExtractNativeEmail(bytes);
      Reply(email != null ? "ok" : "unknown-format", email, null);
      return 0;
    }
    finally
    {
      Array.Clear(bytes, 0, bytes.Length);
    }
  }

  private static int HandleWrite(string accountJsonPath, string accountId, ref bool writeAttempted)
  {
    if (!UuidPattern.IsMatch(accountId) || string.IsNullOrEmpty(accountJsonPath) || !Path.IsPathRooted(accountJsonPath))
    {
      Reply("invalid-input", null, null);
      return 0;
    }

    var previous = ReadCredential();
    if (previous != null)
    {
      try
      {
        if (ExtractNativeEmail(previous) == null)
        {
          Reply("unknown-format", null, null);
          return 0;
        }
      }
      finally
      {
        Array.Clear(previous, 0, previous.Length);
      }
    }

    if (!IsSafeAccountFile(accountJsonPath))
    {
      Reply("incompatible-account", null, null);
      return 0;
    }

    var info = new FileInfo(accountJsonPath);
    if (info.Length < 1 || info.Length > 2 * 1024 * 1024)
    {
      Reply("incompatible-account", null, null);
      return 0;
    }

    var payloadBytes = FormatAccountBytes(File.ReadAllText(accountJsonPath, StrictUtf8), accountId);
    if (payloadBytes == null)
    {
      Reply("incompatible-account", null, null);
      return 0;
    }

    try
    {
      if (payloadBytes.Length > MaxBlob || ExtractNativeEmail(payloadBytes) == null)
      {
        Reply("incompatible-account", null, null);
        return 0;
      }
      writeAttempted = true;
      if (!WriteCredential(payloadBytes) || !MatchesCredential(payloadBytes))
      {
        Reply("unknown-result", null, null);
      }
      else
      {
        Reply("verified", null, null);
      }
      return 0;
    }
    finally
    {
      Array.Clear(payloadBytes, 0, payloadBytes.Length);
    }
  }

  private static bool IsIgnorableBackgroundUpdater(string commandLine)
  {
    return !string.IsNullOrWhiteSpace(commandLine) &&
      BgUpdaterArgPattern.IsMatch(commandLine) &&
      !AcpArgPattern.IsMatch(commandLine);
  }

  private static List<string> SplitCommandLineArgs(string commandLine)
  {
    var args = new List<string>();
    if (string.IsNullOrEmpty(commandLine))
    {
      return args;
    }
    var i = 0;
    var length = commandLine.Length;
    while (i < length && char.IsWhiteSpace(commandLine[i]))
    {
      i++;
    }
    if (i >= length)
    {
      return args;
    }

    // Parse argv[0] per Windows CommandLineToArgvW rules (backslashes do not escape quotes in argv[0]).
    var first = new StringBuilder();
    if (commandLine[i] == '"')
    {
      i++;
      while (i < length && commandLine[i] != '"')
      {
        first.Append(commandLine[i]);
        i++;
      }
      if (i < length && commandLine[i] == '"')
      {
        i++;
      }
    }
    else
    {
      while (i < length && !char.IsWhiteSpace(commandLine[i]))
      {
        first.Append(commandLine[i]);
        i++;
      }
    }
    args.Add(first.ToString());

    // Parse argv[1..] per Windows CommandLineToArgvW / MSVC CRT quoting and backslash-escaping rules.
    while (i < length)
    {
      while (i < length && char.IsWhiteSpace(commandLine[i]))
      {
        i++;
      }
      if (i >= length)
      {
        break;
      }
      var current = new StringBuilder();
      var inQuotes = false;
      while (i < length)
      {
        var backslashes = 0;
        while (i < length && commandLine[i] == '\\')
        {
          backslashes++;
          i++;
        }
        if (i < length && commandLine[i] == '"')
        {
          if (backslashes > 0)
          {
            current.Append('\\', backslashes / 2);
          }
          if (backslashes % 2 == 0)
          {
            if (inQuotes && i + 1 < length && commandLine[i + 1] == '"')
            {
              current.Append('"');
              i += 2;
            }
            else
            {
              inQuotes = !inQuotes;
              i++;
            }
          }
          else
          {
            current.Append('"');
            i++;
          }
          continue;
        }
        if (backslashes > 0)
        {
          current.Append('\\', backslashes);
        }
        if (i >= length || (!inQuotes && char.IsWhiteSpace(commandLine[i])))
        {
          break;
        }
        current.Append(commandLine[i]);
        i++;
      }
      args.Add(current.ToString());
    }
    return args;
  }

  private static bool IsIsolatedApiProviderProcess(string commandLine)
  {
    if (string.IsNullOrWhiteSpace(commandLine))
    {
      return false;
    }
    var args = SplitCommandLineArgs(commandLine);
    string lastValue = null;
    for (var i = 1; i < args.Count; i++)
    {
      var arg = args[i];
      if (string.Equals(arg, "--app-data-dir", StringComparison.OrdinalIgnoreCase) ||
          string.Equals(arg, "--app_data_dir", StringComparison.OrdinalIgnoreCase))
      {
        if (i + 1 < args.Count)
        {
          lastValue = args[i + 1];
          i++;
        }
        else
        {
          lastValue = null;
        }
      }
      else if (arg.StartsWith("--app-data-dir=", StringComparison.OrdinalIgnoreCase) ||
               arg.StartsWith("--app_data_dir=", StringComparison.OrdinalIgnoreCase))
      {
        lastValue = arg.Substring(15);
      }
    }
    return string.Equals(lastValue, "antigravity-api", StringComparison.OrdinalIgnoreCase);
  }

  private static Dictionary<int, string> GetAgyCommandLines()
  {
    try
    {
      var map = new Dictionary<int, string>();
      using (var searcher = new ManagementObjectSearcher("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'agy.exe'"))
      using (var results = searcher.Get())
      {
        foreach (ManagementBaseObject obj in results)
        {
          using (obj)
          {
            var pidObj = obj["ProcessId"];
            if (pidObj == null) continue;
            var pid = Convert.ToInt32(pidObj, CultureInfo.InvariantCulture);
            map[pid] = obj["CommandLine"] as string;
          }
        }
      }
      return map;
    }
    catch
    {
      return null;
    }
  }

  private static int HandleAgyPids()
  {
    var processes = Process.GetProcessesByName("agy");
    var rawPids = new List<int>(processes.Length);
    foreach (var proc in processes)
    {
      try
      {
        rawPids.Add(proc.Id);
      }
      catch
      {
      }
      finally
      {
        proc.Dispose();
      }
    }
    if (rawPids.Count == 0)
    {
      Reply("ok", null, rawPids);
      return 0;
    }
    var cmdLines = GetAgyCommandLines();
    var pids = new List<int>(rawPids.Count);
    foreach (var pid in rawPids)
    {
      string cmd;
      if (cmdLines != null && cmdLines.TryGetValue(pid, out cmd) &&
          (IsIgnorableBackgroundUpdater(cmd) || IsIsolatedApiProviderProcess(cmd)))
      {
        continue;
      }
      pids.Add(pid);
    }
    pids.Sort();
    Reply("ok", null, pids);
    return 0;
  }

  private static bool IsSafeAccountFile(string filePath)
  {
    try
    {
      var attrs = File.GetAttributes(filePath);
      if ((attrs & FileAttributes.ReparsePoint) != 0 || (attrs & FileAttributes.Directory) != 0)
      {
        return false;
      }
      var dir = new DirectoryInfo(Path.GetDirectoryName(filePath));
      while (dir != null)
      {
        var dirAttrs = File.GetAttributes(dir.FullName);
        if ((dirAttrs & FileAttributes.ReparsePoint) != 0 || (dirAttrs & FileAttributes.Directory) == 0)
        {
          return false;
        }
        dir = dir.Parent;
      }
      return true;
    }
    catch
    {
      return false;
    }
  }

  private static byte[] ReadCredential()
  {
    IntPtr pointer;
    if (!CredReadW(Target, 1, 0, out pointer))
    {
      var error = Marshal.GetLastWin32Error();
      if (error == 1168) return null;
      throw new Win32Exception(error);
    }
    try
    {
      var credential = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
      if (credential.CredentialBlobSize == 0 || credential.CredentialBlobSize > MaxBlob || credential.CredentialBlob == IntPtr.Zero)
      {
        return new byte[0];
      }
      var result = new byte[credential.CredentialBlobSize];
      Marshal.Copy(credential.CredentialBlob, result, 0, result.Length);
      return result;
    }
    finally
    {
      CredFree(pointer);
    }
  }

  private static bool WriteCredential(byte[] content)
  {
    if (content.Length == 0 || content.Length > MaxBlob) return false;
    var pointer = Marshal.AllocHGlobal(content.Length);
    try
    {
      Marshal.Copy(content, 0, pointer, content.Length);
      var credential = new Credential
      {
        Type = 1,
        TargetName = Target,
        UserName = "antigravity",
        Persist = 2,
        CredentialBlob = pointer,
        CredentialBlobSize = (uint)content.Length
      };
      return CredWriteW(ref credential, 0);
    }
    finally
    {
      Marshal.Copy(new byte[content.Length], 0, pointer, content.Length);
      Marshal.FreeHGlobal(pointer);
    }
  }

  private static bool MatchesCredential(byte[] expected)
  {
    var current = ReadCredential();
    if (current == null) return false;
    try
    {
      if (current.Length != expected.Length) return false;
      var diff = 0;
      for (var i = 0; i < current.Length; i++) diff |= current[i] ^ expected[i];
      return diff == 0;
    }
    finally
    {
      Array.Clear(current, 0, current.Length);
    }
  }

  private static bool IsValidEmail(string value)
  {
    return !string.IsNullOrEmpty(value) && value.Length <= 254 && EmailPattern.IsMatch(value);
  }

  private static string ExtractNativeEmail(byte[] bytes)
  {
    try
    {
      var serializer = new JavaScriptSerializer { MaxJsonLength = 1024 * 1024 };
      var raw = StrictUtf8.GetString(bytes).TrimStart('\uFEFF');
      var root = serializer.DeserializeObject(raw) as Dictionary<string, object>;
      if (root == null) return null;
      var authMethod = AsString(root, "auth_method");
      if (!string.Equals(authMethod, "consumer", StringComparison.Ordinal)) return null;
      var token = AsDict(root, "token");
      if (token == null || string.IsNullOrEmpty(AsString(token, "refresh_token"))) return null;

      var idTokenEmail = AsString(root, "id_token_email");
      if (!string.IsNullOrEmpty(idTokenEmail))
      {
        return IsValidEmail(idTokenEmail) ? idTokenEmail.ToLowerInvariant() : null;
      }

      var idToken = AsString(root, "id_token");
      if (string.IsNullOrEmpty(idToken)) return null;
      var parts = idToken.Split('.');
      if (parts.Length != 3 || !JwtSegmentPattern.IsMatch(parts[1])) return null;
      var padded = parts[1].Replace('-', '+').Replace('_', '/');
      padded += new string('=', (4 - padded.Length % 4) % 4);
      var claimBytes = Convert.FromBase64String(padded);
      try
      {
        var claims = serializer.DeserializeObject(StrictUtf8.GetString(claimBytes)) as Dictionary<string, object>;
        if (claims == null) return null;
        var email = AsString(claims, "email");
        var iss = AsString(claims, "iss");
        object verifiedObj;
        var emailVerified = claims.TryGetValue("email_verified", out verifiedObj) && verifiedObj is bool && (bool)verifiedObj;
        if (IsValidEmail(email) && emailVerified &&
            (string.Equals(iss, "https://accounts.google.com", StringComparison.Ordinal) ||
             string.Equals(iss, "accounts.google.com", StringComparison.Ordinal)))
        {
          return email.ToLowerInvariant();
        }
      }
      finally
      {
        Array.Clear(claimBytes, 0, claimBytes.Length);
      }
    }
    catch
    {
      return null;
    }
    return null;
  }

  private static byte[] FormatAccountBytes(string rawJson, string expectedId)
  {
    try
    {
      var serializer = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
      var account = serializer.DeserializeObject(rawJson.TrimStart('\uFEFF')) as Dictionary<string, object>;
      if (account == null) return null;
      if (!string.Equals(AsString(account, "id"), expectedId, StringComparison.Ordinal)) return null;
      var email = AsString(account, "email");
      if (!IsValidEmail(email)) return null;
      if (AsBool(account, "disabled") || AsBool(account, "banned") || AsBool(account, "validation_blocked")) return null;

      var token = AsDict(account, "token");
      if (token == null) return null;
      var tokenEmail = AsString(token, "email");
      if (!string.IsNullOrEmpty(tokenEmail) && !string.Equals(tokenEmail, email, StringComparison.OrdinalIgnoreCase)) return null;
      var accessToken = AsString(token, "access_token");
      var refreshToken = AsString(token, "refresh_token");
      if (string.IsNullOrEmpty(accessToken) || string.IsNullOrEmpty(refreshToken)) return null;

      long seconds;
      if (!TryAsLong(token, "expiry_timestamp", out seconds)) return null;
      if (seconds > 10000000000L) seconds /= 1000L;
      if (seconds <= 0) return null;
      var expiry = DateTimeOffset.FromUnixTimeSeconds(seconds).UtcDateTime.ToString(
        "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'",
        CultureInfo.InvariantCulture
      );

      var tokenOut = new Dictionary<string, object>
      {
        { "access_token", accessToken },
        { "token_type", "Bearer" },
        { "refresh_token", refreshToken },
        { "expiry", expiry },
        { "expires_in", 3599 }
      };
      var payload = new Dictionary<string, object>
      {
        { "token", tokenOut },
        { "auth_method", "consumer" },
        { "id_token_email", email }
      };
      var idToken = AsString(token, "id_token");
      if (token.ContainsKey("id_token") && token["id_token"] != null)
      {
        if (idToken == null) return null;
        payload["id_token"] = idToken;
      }

      var serialized = serializer.Serialize(payload);
      return StrictUtf8.GetBytes(serialized);
    }
    catch
    {
      return null;
    }
  }

  private static string AsString(Dictionary<string, object> dict, string key)
  {
    object value;
    return dict.TryGetValue(key, out value) ? value as string : null;
  }

  private static Dictionary<string, object> AsDict(Dictionary<string, object> dict, string key)
  {
    object value;
    return dict.TryGetValue(key, out value) ? value as Dictionary<string, object> : null;
  }

  private static bool AsBool(Dictionary<string, object> dict, string key)
  {
    object value;
    return dict.TryGetValue(key, out value) && value is bool && (bool)value;
  }

  private static bool TryAsLong(Dictionary<string, object> dict, string key, out long result)
  {
    result = 0;
    object value;
    if (!dict.TryGetValue(key, out value) || value == null) return false;
    if (value is int) { result = (int)value; return true; }
    if (value is long) { result = (long)value; return true; }
    if (value is decimal)
    {
      var d = (decimal)value;
      if (d == Math.Truncate(d) && d >= long.MinValue && d <= long.MaxValue) { result = (long)d; return true; }
    }
    if (value is double)
    {
      var dbl = (double)value;
      if (!double.IsNaN(dbl) && !double.IsInfinity(dbl) && dbl == Math.Truncate(dbl) && dbl >= long.MinValue && dbl <= long.MaxValue)
      {
        result = (long)dbl;
        return true;
      }
    }
    return false;
  }

  private static void Reply(string status, string email, List<int> pids)
  {
    var serializer = new JavaScriptSerializer();
    var result = new Dictionary<string, object> { { "status", status } };
    if (email != null) result["email"] = email;
    if (pids != null) result["pids"] = pids;
    Console.Out.WriteLine(serializer.Serialize(result));
  }
}
