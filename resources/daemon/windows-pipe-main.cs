using System;
using System.IO;
using System.IO.Pipes;
using System.ComponentModel;
using Microsoft.Win32.SafeHandles;
using System.Text;
using System.Text.RegularExpressions;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Threading;
using System.Threading.Tasks;
using System.Runtime.InteropServices;

// 独立轻量原生命名管道守护进程（零 System.Web.Extensions / PowerShell 运行时依赖）。
// 完整保留 CreateNamedPipeW 当前用户独占 DACL、PIPE_REJECT_REMOTE_CLIENTS 与内核对端进程身份核验。
public static class TrellisPrivatePipe {
  [StructLayout(LayoutKind.Sequential)]
  struct SecurityAttributes {
    public int Length;
    public IntPtr SecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle;
  }
  [DllImport("kernel32.dll", EntryPoint="CreateNamedPipeW", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern SafePipeHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint maxInstances,
    uint outBufferSize, uint inBufferSize, uint timeout, ref SecurityAttributes attributes);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint clientProcessId);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool CancelIoEx(IntPtr handle, IntPtr lpOverlapped);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool TerminateProcess(IntPtr handle, uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder name, ref uint size);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

  static readonly Regex PipeNamePattern = new Regex(
    @"^(trellis-daemon-v1-[a-f0-9]{64}|crux-gui-lifecycle-[a-f0-9]{64}-[a-f0-9]{16})$",
    RegexOptions.Compiled | RegexOptions.CultureInvariant
  );
  static readonly Regex InboundClosePattern = new Regex(
    @"^\{\s*""id""\s*:\s*(\d+)\s*,\s*""close""\s*:\s*true\s*\}$",
    RegexOptions.Compiled | RegexOptions.CultureInvariant
  );
  static readonly Regex InboundDataPattern = new Regex(
    @"^\{\s*""id""\s*:\s*(\d+)\s*,\s*""data""\s*:\s*""([A-Za-z0-9+/=]+)""\s*\}$",
    RegexOptions.Compiled | RegexOptions.CultureInvariant
  );

  static string EscapeJsonString(string value) {
    if (value == null) return "null";
    var sb = new StringBuilder(value.Length + 16);
    sb.Append('"');
    for (int i = 0; i < value.Length; i++) {
      char c = value[i];
      switch (c) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\b': sb.Append("\\b"); break;
        case '\f': sb.Append("\\f"); break;
        case '\n': sb.Append("\\n"); break;
        case '\r': sb.Append("\\r"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
          else sb.Append(c);
          break;
      }
    }
    sb.Append('"');
    return sb.ToString();
  }

  sealed class ProcessLifetime : WaitHandle {
    public ProcessLifetime(IntPtr handle) { SafeWaitHandle = new SafeWaitHandle(handle, true); }
  }

  sealed class Peer : IDisposable {
    public readonly NamedPipeServerStream Pipe;
    public readonly ProcessLifetime Process;
    public readonly string OwnerJson;
    public RegisteredWaitHandle ExitWatch;
    readonly object queueLock = new object();
    readonly Queue<byte[]> outgoing = new Queue<byte[]>();
    int queuedBytes, queuedFrames;
    bool writing;
    int disposed;

    public Peer(NamedPipeServerStream pipe, uint pid, long connectedAt) {
      Pipe = pipe;
      IntPtr handle = OpenProcess(0x00101000u, false, pid); // SYNCHRONIZE + QUERY_LIMITED_INFORMATION
      if (handle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
      Process = new ProcessLifetime(handle);
      try {
        long creation, exit, kernel, user;
        if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());
        long ticks = DateTime.FromFileTimeUtc(creation).Ticks;
        if (ticks > connectedAt) throw new InvalidOperationException();
        ticks = (ticks / 10) * 10;
        uint length = 4096;
        StringBuilder executable = new StringBuilder((int)length);
        if (!QueryFullProcessImageName(handle, 0, executable, ref length)) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr token;
        if (!OpenProcessToken(handle, 0x0008u, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
        string sid;
        try { using (WindowsIdentity identity = new WindowsIdentity(token)) { sid = identity.User == null ? null : identity.User.Value; } }
        finally { CloseHandle(token); }
        using (WindowsIdentity current = WindowsIdentity.GetCurrent()) {
          if (sid == null || current.User == null || sid != current.User.Value || Process.WaitOne(0)) throw new InvalidOperationException();
        }
        OwnerJson = "{\"pid\":" + ((int)pid).ToString(CultureInfo.InvariantCulture)
          + ",\"startedAt\":" + EscapeJsonString(ticks.ToString(CultureInfo.InvariantCulture))
          + ",\"userId\":" + EscapeJsonString(sid)
          + ",\"executable\":" + EscapeJsonString(executable.ToString()) + "}";
      } catch { Process.Dispose(); throw; }
    }

    public bool Alive() { try { return Interlocked.CompareExchange(ref disposed, 0, 0) == 0 && !Process.WaitOne(0); } catch (ObjectDisposedException) { return false; } }

    public bool Enqueue(byte[] frame) {
      lock (queueLock) {
        if (!Alive() || queuedFrames >= 32 || queuedBytes + frame.Length > 1048576) return false;
        if (Interlocked.Add(ref TotalQueuedBytes, frame.Length) > 4194304) { Interlocked.Add(ref TotalQueuedBytes, -frame.Length); return false; }
        outgoing.Enqueue(frame); queuedBytes += frame.Length; queuedFrames++;
        if (!writing) { writing = true; Task.Run(() => WritePending()); }
        return true;
      }
    }

    void WritePending() {
      while (true) {
        byte[] frame;
        lock (queueLock) {
          if (disposed != 0 || outgoing.Count == 0) { writing = false; return; }
          frame = outgoing.Dequeue();
        }
        bool failed = false;
        try { if (!Alive() || !Pipe.WriteAsync(frame, 0, frame.Length).Wait(5000)) failed = true; }
        catch { failed = true; }
        finally {
          lock (queueLock) { queuedBytes -= frame.Length; queuedFrames--; Interlocked.Add(ref TotalQueuedBytes, -frame.Length); }
        }
        if (failed) { Dispose(); return; }
      }
    }

    public void Dispose() {
      if (Interlocked.Exchange(ref disposed, 1) != 0) return;
      if (ExitWatch != null) ExitWatch.Unregister(null);
      try { if (!Pipe.SafePipeHandle.IsClosed) CancelIoEx(Pipe.SafePipeHandle.DangerousGetHandle(), IntPtr.Zero); } catch { }
      try { Pipe.Dispose(); } catch { }
      try { Process.Dispose(); } catch { }
      lock (queueLock) {
        while (outgoing.Count > 0) { byte[] frame = outgoing.Dequeue(); queuedBytes -= frame.Length; queuedFrames--; Interlocked.Add(ref TotalQueuedBytes, -frame.Length); }
      }
    }
  }

  const int MaxFrame = 262144;
  static readonly ConcurrentDictionary<int, Peer> Clients = new ConcurrentDictionary<int, Peer>();
  static readonly SemaphoreSlim Slots = new SemaphoreSlim(16, 16);
  static readonly object OutputLock = new object();
  static volatile bool Closing;
  static int NextId;
  static int TotalQueuedBytes;
  static NamedPipeServerStream Waiting;

  static void Emit(string text) { lock (OutputLock) { Console.Out.WriteLine(text); Console.Out.Flush(); } }

  static bool ReadAll(Stream stream, byte[] bytes) {
    int offset = 0;
    while (offset < bytes.Length) { int count = stream.Read(bytes, offset, bytes.Length - offset); if (count == 0) return false; offset += count; }
    return true;
  }

  static void ReadClient(int id, Peer peer) {
    NamedPipeServerStream pipe = peer.Pipe;
    try {
      while (!Closing) {
        byte[] header = new byte[4];
        if (!ReadAll(pipe, header)) break;
        int size = System.Net.IPAddress.NetworkToHostOrder(BitConverter.ToInt32(header, 0));
        if (size < 1 || size > MaxFrame) break;
        byte[] data = new byte[size];
        if (!ReadAll(pipe, data) || !peer.Alive()) break;
        Emit("{\"type\":\"frame\",\"id\":" + id.ToString(CultureInfo.InvariantCulture) + ",\"data\":\"" + Convert.ToBase64String(data) + "\"}");
      }
    } catch { } finally {
      Peer removed; Clients.TryRemove(id, out removed);
      peer.Dispose(); Slots.Release();
      Emit("{\"type\":\"closed\",\"id\":" + id.ToString(CultureInfo.InvariantCulture) + "}");
    }
  }

  static NamedPipeServerStream Create(string name, bool first) {
    SecurityIdentifier sid;
    using (WindowsIdentity current = WindowsIdentity.GetCurrent()) { sid = current.User; }
    if (sid == null) throw new InvalidOperationException();
    PipeSecurity security = new PipeSecurity();
    security.SetOwner(sid);
    security.SetAccessRuleProtection(true, false);
    security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
    byte[] descriptor = security.GetSecurityDescriptorBinaryForm();
    IntPtr memory = Marshal.AllocHGlobal(descriptor.Length);
    try {
      Marshal.Copy(descriptor, 0, memory, descriptor.Length);
      SecurityAttributes attributes = new SecurityAttributes {
        Length = Marshal.SizeOf(typeof(SecurityAttributes)), SecurityDescriptor = memory, InheritHandle = false
      };
      uint openMode = 0x00000003u | 0x40000000u | (first ? 0x00080000u : 0u);
      SafePipeHandle handle = CreateNamedPipe(@"\\.\pipe\" + name, openMode, 0x00000008u, 16, 4096, 4096, 0, ref attributes);
      if (handle.IsInvalid) { int error = Marshal.GetLastWin32Error(); handle.Dispose(); throw new Win32Exception(error); }
      try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
      catch { handle.Dispose(); throw; }
    } finally { Marshal.FreeHGlobal(memory); }
  }

  static void Accept(string name) {
    try {
      bool ready = false;
      while (!Closing) {
        Slots.Wait();
        NamedPipeServerStream pipe = Create(name, !ready);
        Waiting = pipe;
        if (!ready) { Emit("{\"type\":\"ready\"}"); ready = true; }
        pipe.WaitForConnection();
        long connectedAt = DateTime.UtcNow.Ticks;
        Waiting = null;
        if (Closing) { pipe.Dispose(); break; }
        uint clientPid;
        if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out clientPid) || clientPid == 0) { pipe.Dispose(); Slots.Release(); continue; }
        Peer peer;
        try { peer = new Peer(pipe, clientPid, connectedAt); }
        catch { pipe.Dispose(); Slots.Release(); continue; }
        int id = Interlocked.Increment(ref NextId);
        Clients[id] = peer;
        peer.ExitWatch = ThreadPool.RegisterWaitForSingleObject(peer.Process, (state, timedOut) => { try { peer.Pipe.Dispose(); } catch { } }, null, Timeout.Infinite, true);
        Emit("{\"type\":\"connected\",\"id\":" + id.ToString(CultureInfo.InvariantCulture) + ",\"clientPid\":" + clientPid.ToString(CultureInfo.InvariantCulture) + ",\"owner\":" + peer.OwnerJson + "}");
        Task.Run(() => ReadClient(id, peer));
      }
    } catch { if (!Closing) Emit("{\"type\":\"fatal\"}"); }
  }

  public static void Run(string name) {
    if (string.IsNullOrEmpty(name) || !PipeNamePattern.IsMatch(name)) throw new ArgumentException("Invalid pipe name");
    Console.InputEncoding = Encoding.UTF8;
    Console.OutputEncoding = new UTF8Encoding(false);
    Task.Run(() => Accept(name));
    try {
      string line;
      while ((line = Console.ReadLine()) != null) {
        if (line.Length > 400000) break;
        if (line.Length == 0) continue;
        Match closeMatch = InboundClosePattern.Match(line);
        if (closeMatch.Success) {
          int closeId = int.Parse(closeMatch.Groups[1].Value, CultureInfo.InvariantCulture);
          Peer closePeer;
          if (Clients.TryGetValue(closeId, out closePeer)) closePeer.Dispose();
          continue;
        }
        Match dataMatch = InboundDataPattern.Match(line);
        if (!dataMatch.Success) throw new InvalidOperationException("invalid-bridge-command");
        int id = int.Parse(dataMatch.Groups[1].Value, CultureInfo.InvariantCulture);
        Peer peer;
        if (!Clients.TryGetValue(id, out peer)) continue;
        if (!peer.Alive()) { peer.Dispose(); continue; }
        byte[] data = Convert.FromBase64String(dataMatch.Groups[2].Value);
        if (data.Length < 1 || data.Length > MaxFrame) break;
        byte[] frame = new byte[data.Length + 4];
        Buffer.BlockCopy(BitConverter.GetBytes(System.Net.IPAddress.HostToNetworkOrder(data.Length)), 0, frame, 0, 4);
        Buffer.BlockCopy(data, 0, frame, 4, data.Length);
        if (!peer.Enqueue(frame)) peer.Dispose();
      }
    } catch { Emit("{\"type\":\"fatal\"}"); } finally {
      Closing = true;
      try { var w = Waiting; if (w != null && !w.SafePipeHandle.IsClosed) CancelIoEx(w.SafePipeHandle.DangerousGetHandle(), IntPtr.Zero); } catch { }
      foreach (var peer in Clients.Values) {
        try { if (!peer.Pipe.SafePipeHandle.IsClosed) CancelIoEx(peer.Pipe.SafePipeHandle.DangerousGetHandle(), IntPtr.Zero); } catch { }
      }
      try { TerminateProcess(GetCurrentProcess(), 0u); } catch { }
      Environment.Exit(0);
    }
  }

  public static int Main(string[] args) {
    if (args == null || args.Length != 1 || !PipeNamePattern.IsMatch(args[0])) return 71;
    Run(args[0]);
    return 0;
  }
}
