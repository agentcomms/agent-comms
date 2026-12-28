// The board as an app in the notification area: it runs the board without a window.
// "Start board.cmd" builds it with the C# compiler that is part of Windows (C# 5).
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;
using Timer = System.Windows.Forms.Timer;

[assembly: System.Reflection.AssemblyTitle("agent-comms")]
[assembly: System.Reflection.AssemblyProduct("agent-comms")]

static class Program {
  [STAThread]
  static void Main(string[] args) {
    bool first;
    using (var only = new Mutex(true, "Local\\agent-comms-tray", out first))
    using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\agent-comms-show")) {
      // A second start only opens the page of the first one.
      if (!first) { show.Set(); return; }
      Application.EnableVisualStyles();
      Application.Run(new Tray(show, Array.IndexOf(args, "--quiet") < 0));
    }
  }
}

sealed class Tray : ApplicationContext {
  const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
  readonly string root = AppDomain.CurrentDomain.BaseDirectory;
  readonly NotifyIcon icon = new NotifyIcon();
  readonly ToolStripMenuItem state = new ToolStripMenuItem { Enabled = false };
  readonly ToolStripMenuItem atLogin = new ToolStripMenuItem("Start with Windows");
  readonly Timer timer = new Timer { Interval = 500 };
  readonly EventWaitHandle show;
  readonly Icon on = Draw(true), off = Draw(false);
  readonly object logLock = new object();
  Process board;
  /// <summary>Asks the board to stop, and waits for the agents.</summary>
  Process stopper;
  bool again;
  Job job;
  StreamWriter log;
  DateTime started, retryAt;
  int failures;
  bool openWhenReady, running, told;

  string DataFolder { get { return Environment.GetEnvironmentVariable("AGENT_COMMS_HOME") ?? Path.Combine(root, "data"); } }
  /// <summary>The board is one program. Without it, the older one that Node runs starts.</summary>
  string Program { get { return Path.Combine(root, "bin", "agent-comms.exe"); } }
  ProcessStartInfo Command(string words) {
    var own = File.Exists(Program);
    var command = new ProcessStartInfo(own ? Program : "node", own ? words : words == "start" ? "src\\main.ts" : "src\\cli.ts " + words) { WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true };
    command.EnvironmentVariables["AGENT_COMMS_HOME"] = DataFolder;
    return command;
  }
  string LogFile { get { return Path.Combine(DataFolder, "board.log"); } }

  public Tray(EventWaitHandle show, bool open) {
    this.show = show;
    openWhenReady = open;
    var menu = new ContextMenuStrip();
    var openItem = new ToolStripMenuItem("Open board", null, delegate { OpenPage(); });
    openItem.Font = new Font(openItem.Font, FontStyle.Bold);
    atLogin.Click += delegate { ToggleLogin(); };
    menu.Items.AddRange(new ToolStripItem[] {
      state, new ToolStripSeparator(), openItem,
      new ToolStripMenuItem("Restart board", null, delegate { Leave(true); }),
      new ToolStripMenuItem("Show log", null, delegate { if (File.Exists(LogFile)) Process.Start("notepad.exe", "\"" + LogFile + "\""); }),
      atLogin, new ToolStripSeparator(),
      new ToolStripMenuItem("Quit", null, delegate { Leave(false); }),
    });
    menu.Opening += delegate { using (var key = Registry.CurrentUser.OpenSubKey(RunKey)) atLogin.Checked = key != null && key.GetValue("agent-comms") != null; };
    icon.ContextMenuStrip = menu;
    icon.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenPage(); };
    icon.BalloonTipClicked += delegate { if (File.Exists(LogFile) && !running) Process.Start("notepad.exe", "\"" + LogFile + "\""); };
    timer.Tick += delegate { Look(); };
    StartBoard();
    icon.Visible = true;
    timer.Start();
  }

  void Say(string words, bool up) {
    running = up;
    state.Text = words;
    icon.Text = "agent-comms: " + words;
    icon.Icon = up ? on : off;
  }

  /// <summary>Quits once the agents have saved and stopped. A restart stops nobody: the agents work on, and the board finds them again. Chosen a second time, it does not wait.</summary>
  void Leave(bool restart) {
    if (board == null || !running || stopper != null) { EndWait(); Left(restart); return; }
    again = restart;
    try {
      var own = File.Exists(Program);
      stopper = Process.Start(Command(restart && own ? "stop --restart" : "stop"));
      Say(restart ? own ? "Restarting" : "Restarts when the agents have stopped" : "Quits when the agents have stopped", true);
    } catch (System.ComponentModel.Win32Exception) { Left(restart); }
  }
  void Left(bool restart) {
    if (!restart) { Quit(); return; }
    StopBoard();
    failures = 0;
    StartBoard();
  }
  void EndWait() {
    if (stopper != null) { if (!stopper.HasExited) stopper.Kill(); stopper.Dispose(); }
    stopper = null;
  }

  void StartBoard() {
    Say("Starting", false);
    started = DateTime.Now;
    retryAt = DateTime.MaxValue;
    try {
      Directory.CreateDirectory(DataFolder);
      if (File.Exists(LogFile) && new FileInfo(LogFile).Length > 2000000) File.Delete(LogFile);
      log = new StreamWriter(new FileStream(LogFile, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
      Write("--- " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " start");
      var command = Command("start");
      command.RedirectStandardOutput = command.RedirectStandardError = true;
      command.StandardOutputEncoding = command.StandardErrorEncoding = Encoding.UTF8;
      board = new Process { StartInfo = command };
      board.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { Write(e.Data); };
      board.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { Write(e.Data); };
      board.Start();
      job = new Job();
      job.Add(board);
      board.BeginOutputReadLine();
      board.BeginErrorReadLine();
    } catch (Exception error) {
      Write(error.Message);
      board = null;
      Failed(error is System.ComponentModel.Win32Exception ? "The board could not be started: bin\\agent-comms.exe is missing, and so is Node.js." : error.Message);
    }
  }

  void Write(string line) {
    lock (logLock) if (line != null && log != null) log.WriteLine(line);
  }

  void Failed(string why) {
    failures++;
    retryAt = DateTime.Now.AddSeconds(Math.Min(60, 5 * failures));
    Say("Not running, trying again", false);
    if (told) return;
    told = true;
    icon.ShowBalloonTip(10000, "The board is not running", why, ToolTipIcon.Warning);
  }

  void Look() {
    if (show.WaitOne(0)) OpenPage();
    if (board != null && board.HasExited) {
      var code = board.ExitCode;
      CloseBoard();
      if (stopper != null) { EndWait(); Left(again); return; }
      if (code == 4) { failures = 0; StartBoard(); return; }
      if (code == 3) { retryAt = DateTime.MaxValue; Say("Stopped", false); return; }
      Failed(code == 0 ? "Another copy of the board is already running." : "It stopped by itself. Click here for the log.");
    }
    if (stopper != null && stopper.HasExited && board != null) {
      // Somebody pressed Continue on the page, or the board could not be asked.
      var asked = stopper.ExitCode == 0;
      EndWait();
      if (asked) Say("Running", true); else Left(again);
    }
    if (board == null && DateTime.Now >= retryAt) StartBoard();
    if (board != null && !running && Answers()) {
      Say("Running", true);
      told = false;
      if (openWhenReady) OpenPage();
    }
    if (running && DateTime.Now - started > TimeSpan.FromMinutes(5)) failures = 0;
  }

  /** The address of the page and the key that logs the leader in. */
  Match Server() {
    try { return Regex.Match(File.ReadAllText(Path.Combine(DataFolder, "server.json")), "\"port\":(\\d+),\"leaderKey\":\"([\\w-]+)\""); }
    catch (IOException) { return Match.Empty; }
  }
  bool Answers() {
    // The file is written once the port is open, so an older one from the last run does not count.
    var file = new FileInfo(Path.Combine(DataFolder, "server.json"));
    if (!file.Exists || file.LastWriteTime < started) return false;
    var server = Server();
    if (!server.Success) return false;
    try { using (new TcpClient("127.0.0.1", int.Parse(server.Groups[1].Value))) return true; }
    catch (SocketException) { return false; }
  }
  void OpenPage() {
    if (!running) { openWhenReady = true; if (board == null) StartBoard(); return; }
    openWhenReady = false;
    var server = Server();
    if (server.Success) Process.Start("http://127.0.0.1:" + server.Groups[1].Value + "/#" + server.Groups[2].Value);
  }

  void ToggleLogin() {
    using (var key = Registry.CurrentUser.CreateSubKey(RunKey)) {
      if (atLogin.Checked) key.DeleteValue("agent-comms", false);
      else key.SetValue("agent-comms", "\"" + Application.ExecutablePath + "\" --quiet");
    }
  }

  void StopBoard() {
    if (board != null && !board.HasExited) { job.Dispose(); board.WaitForExit(5000); }
    CloseBoard();
  }
  void CloseBoard() {
    if (job != null) job.Dispose();
    if (board != null) board.Dispose();
    job = null;
    board = null;
    lock (logLock) { if (log != null) log.Dispose(); log = null; }
  }
  void Quit() {
    timer.Stop();
    icon.Visible = false;
    StopBoard();
    ExitThread();
  }

  [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr handle);
  /// <summary>A bubble whose tail hangs straight down at `tail`, and slants towards its middle.</summary>
  static GraphicsPath Bubble(int x, int y, int w, int h, int tail) {
    var path = new GraphicsPath { FillMode = FillMode.Winding };
    path.AddArc(x, y, 10, 10, 180, 90); path.AddArc(x + w - 10, y, 10, 10, 270, 90);
    path.AddArc(x + w - 10, y + h - 10, 10, 10, 0, 90); path.AddArc(x, y + h - 10, 10, 10, 90, 90);
    path.CloseFigure();
    var inward = tail < x + w / 2 ? 5 : -5;
    path.AddPolygon(inward > 0 ? new[] { new Point(tail, y + h - 2), new Point(tail + inward, y + h - 2), new Point(tail, y + h + 4) } : new[] { new Point(tail + inward, y + h - 2), new Point(tail, y + h - 2), new Point(tail, y + h + 4) });
    return path;
  }
  static Icon Draw(bool up) {
    using (var bitmap = new Bitmap(32, 32)) {
      using (var g = Graphics.FromImage(bitmap)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        // The same picture as web/icon.svg: two speech bubbles, and what they share.
        using (var one = Bubble(1, 1, 22, 18, 5)) using (var two = Bubble(9, 8, 22, 18, 26))
        using (var amber = new SolidBrush(up ? Color.FromArgb(237, 170, 67) : Color.FromArgb(150, 154, 164)))
        using (var shared = new SolidBrush(up ? Color.FromArgb(38, 53, 110) : Color.FromArgb(64, 68, 78)))
        using (var blue = new SolidBrush(up ? Color.FromArgb(71, 117, 224) : Color.FromArgb(104, 108, 118))) {
          g.FillPath(amber, one); g.FillPath(blue, two);
          g.SetClip(one); g.FillPath(shared, two); g.ResetClip();
        }
      }
      var handle = bitmap.GetHicon();
      try { return (Icon)Icon.FromHandle(handle).Clone(); } finally { DestroyIcon(handle); }
    }
  }
}

/** Ends the board together with every program it started, also when this app itself is ended. */
sealed class Job : IDisposable {
  [StructLayout(LayoutKind.Sequential)]
  struct Limits {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinSet, MaxSet; public uint Processes; public UIntPtr Affinity; public uint Priority, Scheduling;
    public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  IntPtr handle = CreateJobObject(IntPtr.Zero, null);
  public Job() {
    var limits = new Limits { Flags = 0x2000 }; // Kill on close.
    if (!SetInformationJobObject(handle, 9, ref limits, Marshal.SizeOf(typeof(Limits)))) throw new InvalidOperationException("Windows refused the job: " + Marshal.GetLastWin32Error());
  }
  public void Add(Process process) {
    if (!AssignProcessToJobObject(handle, process.Handle)) throw new InvalidOperationException("Windows refused to watch the board: " + Marshal.GetLastWin32Error());
  }
  public void Dispose() {
    if (handle != IntPtr.Zero) CloseHandle(handle);
    handle = IntPtr.Zero;
  }
}
