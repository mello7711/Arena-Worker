using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Threading;
[assembly: AssemblyProduct("Arena Worker")]
[assembly: AssemblyTitle("Arena Worker Setup")]
[assembly: AssemblyDescription("Arena Worker 安装向导")]
class Setup {
 static readonly Color Bg=Color.FromArgb(37,37,35),Ink=Color.FromArgb(244,240,235),Dim=Color.FromArgb(190,185,177),Accent=Color.FromArgb(130,183,153),Line=Color.FromArgb(65,61,57),Card=Color.FromArgb(44,43,40);
 static string AppVersion(){Version v=Assembly.GetExecutingAssembly().GetName().Version;return v==null?"":(v.Major+"."+v.Minor+"."+Math.Max(0,v.Build));}
 sealed class InstallProgress {public int Percent;public string Phase;public InstallProgress(int percent,string phase){Percent=percent;Phase=phase;}}
 static void Report(IProgress<InstallProgress> progress,int percent,string phase){if(progress!=null)progress.Report(new InstallProgress(percent,phase));}
 static readonly string[] RequiredFiles={"VERSION.txt","launch.ps1","desktop/main.cjs","desktop/package.json","desktop/guide.html","runtime/node.exe","node_modules/electron/dist/electron.exe","desktop/mcp-runtime/bin/cloudflared.exe","bundled/mihomo.exe"};
 static void ValidatePayload(ZipArchive zip){
  var names=new HashSet<string>(StringComparer.OrdinalIgnoreCase);foreach(var entry in zip.Entries)names.Add(entry.FullName.Replace('\\','/'));
  foreach(string name in RequiredFiles)if(!names.Contains("ArenaWorker/"+name))throw new InvalidDataException("安装包不完整，缺少 "+name+"。请使用正式安装包。");
 }
 static string RandomKey(int bytes){byte[] data=new byte[bytes];using(var rng=RandomNumberGenerator.Create())rng.GetBytes(data);return BitConverter.ToString(data).Replace("-","").ToLowerInvariant();}
 static string Install(string dest,bool test,IProgress<InstallProgress> progress=null,CancellationToken cancel=default(CancellationToken)){
  if(String.IsNullOrWhiteSpace(dest)||!Path.IsPathRooted(dest)||dest.Contains("\""))throw new IOException("请选择完整的安装文件夹路径。");
  dest=Path.GetFullPath(dest).TrimEnd(Path.DirectorySeparatorChar);
  if(String.Equals(dest,Path.GetPathRoot(dest).TrimEnd(Path.DirectorySeparatorChar),StringComparison.OrdinalIgnoreCase))throw new IOException("不能安装到磁盘根目录，请选择一个空文件夹。");
  if(Directory.Exists(dest)&&Directory.GetFileSystemEntries(dest).Length>0)throw new IOException("这个文件夹不是空的。请选择新文件夹，避免覆盖旧版或个人数据。");
  string parent=Path.GetDirectoryName(dest),stage=null;bool committed=false;
  Report(progress,0,"正在检查安装包…");
  try{
   using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("payload")){
    if(stream==null)throw new InvalidDataException("安装包缺少程序文件，请重新下载安装包。");
    using(var zip=new ZipArchive(stream,ZipArchiveMode.Read)){
     ValidatePayload(zip);
     long total=0;foreach(var e in zip.Entries)total+=e.Length;
     string root=Path.GetPathRoot(dest);if(!root.StartsWith(@"\\")&&new DriveInfo(root).AvailableFreeSpace<total+64*1024*1024)throw new IOException("目标磁盘空间不足，请更换安装位置。");
     Directory.CreateDirectory(parent);
     stage=Path.GetFullPath(Path.Combine(parent,".aw-"+Guid.NewGuid().ToString("N")));
     if(!stage.StartsWith(Path.GetFullPath(parent).TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))throw new IOException("无法创建安装临时目录。");
     Directory.CreateDirectory(stage);string prefix=stage+Path.DirectorySeparatorChar;
     long copied=0;byte[] buffer=new byte[131072];var clock=Stopwatch.StartNew();
     foreach(var entry in zip.Entries){
      cancel.ThrowIfCancellationRequested();
      string name=entry.FullName.Replace('\\','/');
      if(name=="ArenaWorker/")continue;
      if(!name.StartsWith("ArenaWorker/",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException("安装包目录结构不正确。");
      string relative=name.Substring("ArenaWorker/".Length);
      if(relative.StartsWith(".arena-gui/",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException("安装包包含不应分发的个人运行数据。");
      string target=Path.GetFullPath(Path.Combine(stage,relative.Replace('/',Path.DirectorySeparatorChar)));
      if(!target.StartsWith(prefix,StringComparison.OrdinalIgnoreCase))throw new InvalidDataException("安装包包含越界文件路径。");
      if(name.EndsWith("/")){Directory.CreateDirectory(target);continue;}
      Directory.CreateDirectory(Path.GetDirectoryName(target));
      using(var input=entry.Open())using(var output=new FileStream(target,FileMode.CreateNew,FileAccess.Write,FileShare.None)){
       int read;while((read=input.Read(buffer,0,buffer.Length))>0){cancel.ThrowIfCancellationRequested();output.Write(buffer,0,read);copied+=read;if(clock.ElapsedMilliseconds>100){Report(progress,(int)(copied*90/Math.Max(1,total)),"正在安装程序文件…");clock.Restart();}}
      }
     }
    }
   }
   cancel.ThrowIfCancellationRequested();Report(progress,92,"正在初始化本地配置…");
   string tools=Path.Combine(stage,@".arena-gui\tools");Directory.CreateDirectory(tools);File.Copy(Path.Combine(stage,@"bundled\mihomo.exe"),Path.Combine(tools,"mihomo.exe"));
   File.WriteAllText(Path.Combine(stage,@".arena-gui\.env"),"HOST=127.0.0.1\r\nPORT=20140\r\nARENA_AGENT_BRIDGE_KEY="+RandomKey(24)+"\r\nSTORAGE_ENCRYPTION_KEY="+RandomKey(32)+"\r\n",new System.Text.UTF8Encoding(false));
   cancel.ThrowIfCancellationRequested();Report(progress,96,"正在完成安装…");
   // Only an empty destination may be removed; never overwrite existing user data.
   if(Directory.Exists(dest))Directory.Delete(dest,false);
   Directory.Move(stage,dest);committed=true;
   string warning="";
   if(!test){try{CreateShortcuts(dest);}catch{warning="程序已安装，但快捷方式未能创建。可使用下方按钮打开 Arena Worker。";}}
   Report(progress,100,"安装完成");return warning;
  }finally{
   // stage is a newly-created sibling owned solely by this install attempt.
   if(!committed&&stage!=null&&Directory.Exists(stage)){try{Directory.Delete(stage,true);}catch{}}
  }
 }
 static void CreateShortcuts(string dest){
  object shell=null;
  try{
   Type type=Type.GetTypeFromProgID("WScript.Shell");shell=Activator.CreateInstance(type);
   foreach(string folder in new[]{Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),Environment.GetFolderPath(Environment.SpecialFolder.Programs)}){
    if(String.IsNullOrEmpty(folder))continue;Directory.CreateDirectory(folder);
    object link=null;try{
     link=type.InvokeMember("CreateShortcut",BindingFlags.InvokeMethod,null,shell,new object[]{Path.Combine(folder,"Arena Worker.lnk")});Type lt=link.GetType();
     lt.InvokeMember("TargetPath",BindingFlags.SetProperty,null,link,new object[]{Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe")});
     lt.InvokeMember("Arguments",BindingFlags.SetProperty,null,link,new object[]{"-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \""+Path.Combine(dest,"launch.ps1")+"\""});
     lt.InvokeMember("WorkingDirectory",BindingFlags.SetProperty,null,link,new object[]{dest});lt.InvokeMember("IconLocation",BindingFlags.SetProperty,null,link,new object[]{Path.Combine(dest,@"desktop\arena-icon.ico")+",0"});
     lt.InvokeMember("Save",BindingFlags.InvokeMethod,null,link,null);
    }finally{if(link!=null&&Marshal.IsComObject(link))Marshal.FinalReleaseComObject(link);}
   }
  }finally{if(shell!=null&&Marshal.IsComObject(shell))Marshal.FinalReleaseComObject(shell);}
 }
 class InstallBar:Control {
  int value;public int Value{get{return value;}set{this.value=Math.Max(0,Math.Min(100,value));Invalidate();}}
  public InstallBar(){DoubleBuffered=true;}
  protected override void OnPaint(PaintEventArgs e){using(Brush track=new SolidBrush(Line))e.Graphics.FillRectangle(track,ClientRectangle);using(Brush fill=new SolidBrush(Accent))e.Graphics.FillRectangle(fill,0,0,Width*value/100,Height);}
 }
 static GraphicsPath RoundRect(Rectangle r,int radius){
  int d=radius*2;GraphicsPath p=new GraphicsPath();
  p.AddArc(r.X,r.Y,d,d,180,90);p.AddArc(r.Right-d,r.Y,d,d,270,90);
  p.AddArc(r.Right-d,r.Bottom-d,d,d,0,90);p.AddArc(r.X,r.Bottom-d,d,d,90,90);p.CloseFigure();return p;
 }
 class SoftButton:Button {
  public bool Primary;bool over;
  public SoftButton(){SetStyle(ControlStyles.UserPaint|ControlStyles.AllPaintingInWmPaint|ControlStyles.OptimizedDoubleBuffer,true);}
  protected override void OnMouseEnter(EventArgs e){over=true;Invalidate();base.OnMouseEnter(e);}
  protected override void OnMouseLeave(EventArgs e){over=false;Invalidate();base.OnMouseLeave(e);}
  protected override void OnPaint(PaintEventArgs e){
   e.Graphics.Clear(Parent==null?Bg:Parent.BackColor);e.Graphics.SmoothingMode=SmoothingMode.AntiAlias;
   Rectangle r=new Rectangle(1,1,Width-3,Height-3);
   Color fill=!Enabled?Line:(Primary?(over?Color.FromArgb(224,220,214):Ink):(over?Color.FromArgb(69,68,63):Color.FromArgb(58,57,53)));
   using(GraphicsPath p=RoundRect(r,Math.Max(1,(int)Math.Round(9*e.Graphics.DpiX/96F))))using(Brush b=new SolidBrush(fill)){e.Graphics.FillPath(b,p);if(!Primary)using(Pen pen=new Pen(Line))e.Graphics.DrawPath(pen,p);}
   TextRenderer.DrawText(e.Graphics,Text,Font,ClientRectangle,!Enabled?Dim:(Primary?Bg:Ink),TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter|TextFormatFlags.EndEllipsis);
   if(Focused&&ShowFocusCues)ControlPaint.DrawFocusRectangle(e.Graphics,Rectangle.Inflate(r,-5,-5));
  }
 }
 class Surface:Panel {
  public Surface(){DoubleBuffered=true;BackColor=Bg;}
  protected override void OnPaint(PaintEventArgs e){e.Graphics.SmoothingMode=SmoothingMode.AntiAlias;using(GraphicsPath p=RoundRect(new Rectangle(0,0,Width-1,Height-1),Math.Max(1,(int)Math.Round(12*e.Graphics.DpiX/96F))))using(Brush b=new SolidBrush(Card))using(Pen pen=new Pen(Line)){e.Graphics.FillPath(b,p);e.Graphics.DrawPath(pen,p);}base.OnPaint(e);}
 }
 [DllImport("user32.dll")] static extern bool ReleaseCapture();
 [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd,int message,IntPtr wparam,IntPtr lparam);
 [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd,int attr,ref int value,int size);
 class Frame:Form {
  protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);try{int corners=2;DwmSetWindowAttribute(Handle,33,ref corners,4);}catch{}}
  protected override void OnPaint(PaintEventArgs e){base.OnPaint(e);e.Graphics.SmoothingMode=SmoothingMode.AntiAlias;using(GraphicsPath p=RoundRect(new Rectangle(0,0,Width-1,Height-1),Math.Max(1,(int)(10*e.Graphics.DpiX/96))))using(Pen pen=new Pen(Line))e.Graphics.DrawPath(pen,p);}
 }
 class CloseDot:Button {
  bool over;
  public CloseDot(){SetStyle(ControlStyles.UserPaint|ControlStyles.AllPaintingInWmPaint|ControlStyles.OptimizedDoubleBuffer,true);FlatStyle=FlatStyle.Flat;FlatAppearance.BorderSize=0;TabStop=true;AccessibleName="关闭安装器";}
  protected override void OnMouseEnter(EventArgs e){over=true;Invalidate();base.OnMouseEnter(e);}
  protected override void OnMouseLeave(EventArgs e){over=false;Invalidate();base.OnMouseLeave(e);}
  protected override void OnPaint(PaintEventArgs e){e.Graphics.Clear(Bg);e.Graphics.SmoothingMode=SmoothingMode.AntiAlias;int pad=Math.Max(2,Width/5);Rectangle r=new Rectangle(pad,pad,Width-pad*2,Height-pad*2);using(Brush b=new SolidBrush(Enabled?Color.FromArgb(255,95,87):Line))e.Graphics.FillEllipse(b,r);if(over||Focused){using(Pen pen=new Pen(Color.FromArgb(70,35,30),Math.Max(1,Width/20F))){float a=Width*.39F,z=Width*.61F;e.Graphics.DrawLine(pen,a,a,z,z);e.Graphics.DrawLine(pen,z,a,a,z);}}}
 }
 class Pill:Control {
  public Pill(){DoubleBuffered=true;Font=new Font("Microsoft YaHei UI",8.5F);}
  protected override void OnPaint(PaintEventArgs e){e.Graphics.Clear(Bg);e.Graphics.SmoothingMode=SmoothingMode.AntiAlias;using(GraphicsPath p=RoundRect(new Rectangle(0,0,Width-1,Height-1),Height/2-1))using(Brush b=new SolidBrush(Color.FromArgb(41,63,46)))e.Graphics.FillPath(b,p);TextRenderer.DrawText(e.Graphics,Text,Font,ClientRectangle,Accent,TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter);}
 }
 static void CompactControls(Control parent,float factor){
  var controls=new System.Collections.Generic.List<Control>();
  Action<Control> collect=null;collect=p=>{foreach(Control c in p.Controls){controls.Add(c);collect(c);}};collect(parent);
  var bounds=new System.Collections.Generic.Dictionary<Control,Rectangle>();
  foreach(Control c in controls)bounds[c]=c.Bounds;
  var fonts=new System.Collections.Generic.Dictionary<Control,Font>();
  foreach(Control c in controls)fonts[c]=c.Font;
  foreach(Control c in controls){Font font=fonts[c];c.Font=new Font(font.FontFamily,font.Size*0.86F,font.Style);}
  foreach(Control c in controls){Rectangle r=bounds[c];c.SetBounds((int)Math.Round(r.X*factor),(int)Math.Round(r.Y*factor),(int)Math.Round(r.Width*factor),(int)Math.Round(r.Height*factor));}
 }
 static Button MakeButton(string text,bool primary,int x,int y,int w){
  SoftButton b=new SoftButton();b.Primary=primary;b.Text=text;b.Left=x;b.Top=y;b.Width=w;b.Height=42;
  b.FlatStyle=FlatStyle.Flat;b.FlatAppearance.BorderSize=0;b.Cursor=Cursors.Hand;
  b.Font=new Font("Microsoft YaHei UI",10F,primary?FontStyle.Bold:FontStyle.Regular);return b;
 }
 static Label MakeLabel(string text,float size,bool bold,Color color){
  Label l=new Label();
  l.Text=text;l.AutoSize=true;l.ForeColor=color;l.BackColor=Color.Transparent;
  l.Font=new Font("Microsoft YaHei UI",size,bold?FontStyle.Bold:FontStyle.Regular);
  return l;
 }
 [STAThread] static int Main(string[] args){
  AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling",false);
  AppContext.SetSwitch("Switch.System.IO.BlockLongPaths",false);
  if(args.Length==2&&args[0]=="--test-install"){try{Install(args[1],true);return 0;}catch(Exception e){Console.Error.WriteLine(e);return 1;}}
  Application.EnableVisualStyles();
  Application.SetCompatibleTextRenderingDefault(false);
  Form f=new Frame();f.SuspendLayout();
  f.Text="安装 Arena Worker";f.ClientSize=new Size(560,400);
  f.StartPosition=FormStartPosition.CenterScreen;f.FormBorderStyle=FormBorderStyle.None;
  f.MaximizeBox=false;f.MinimizeBox=false;f.BackColor=Bg;f.ForeColor=Ink;
  f.Font=new Font("Microsoft YaHei UI",10F);
  f.AutoScaleDimensions=new SizeF(96F,96F);f.AutoScaleMode=AutoScaleMode.None;
  try{f.Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);}catch{}
  Panel header=new Panel();header.SetBounds(1,1,558,59);header.BackColor=Bg;
  Label t1=MakeLabel("Arena Worker",12F,true,Ink);t1.Left=22;t1.Top=17;header.Controls.Add(t1);
  Pill version=new Pill();version.Text="安装向导 · v"+AppVersion();version.SetBounds(150,17,136,24);header.Controls.Add(version);
  CloseDot close=new CloseDot();close.SetBounds(514,17,24,24);header.Controls.Add(close);
  MouseEventHandler drag=delegate(object sender,MouseEventArgs e){if(e.Button==MouseButtons.Left){ReleaseCapture();SendMessage(f.Handle,0xA1,(IntPtr)2,IntPtr.Zero);}};
  header.MouseDown+=drag;t1.MouseDown+=drag;version.MouseDown+=drag;f.Controls.Add(header);

  Panel page1=new Panel();page1.SetBounds(1,60,558,338);page1.BackColor=Bg;
  Label l1=MakeLabel("选择安装位置",15F,true,Ink);l1.Left=23;l1.Top=18;page1.Controls.Add(l1);
  Label hint=MakeLabel("使用默认位置，或选择一个空文件夹。",9F,false,Dim);hint.Left=23;hint.Top=53;page1.Controls.Add(hint);
  Surface pathBox=new Surface();pathBox.SetBounds(23,84,412,40);
  TextBox path=new TextBox();path.SetBounds(12,11,388,24);path.Font=new Font("Microsoft YaHei UI",9F);path.BackColor=Card;path.ForeColor=Ink;path.BorderStyle=BorderStyle.None;
  path.Text=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"Programs\Arena Worker");pathBox.Controls.Add(path);page1.Controls.Add(pathBox);
  Button browse=MakeButton("浏览…",false,447,84,88);browse.Height=40;page1.Controls.Add(browse);
  string[] names={"浏览器内核","本地 MCP","Cloudflare"};string[] notes={"内嵌 Chromium","桌面与浏览器工具","已包含客户端"};
  for(int i=0;i<3;i++){
   Surface feature=new Surface();feature.SetBounds(23+i*175,148,162,66);
   Label name=MakeLabel(names[i],10F,true,Ink);name.Left=14;name.Top=12;name.BackColor=Card;feature.Controls.Add(name);
   Label note=MakeLabel(notes[i],8.5F,false,Dim);note.Left=14;note.Top=38;note.BackColor=Card;feature.Controls.Add(note);page1.Controls.Add(feature);
  }
  Label info=new Label();info.SetBounds(23,232,512,40);info.ForeColor=Dim;info.Font=new Font("Microsoft YaHei UI",8.5F);info.BackColor=Bg;
  info.Text="cloudflared 不注册系统服务；公网访问在本地 MCP 中配置。\r\n扩展安装和首次使用说明，可在安装完成后查看指南。";page1.Controls.Add(info);
  InstallBar bar=new InstallBar();bar.SetBounds(23,278,512,4);bar.Visible=false;page1.Controls.Add(bar);
  Label status=new Label();status.SetBounds(23,292,264,36);status.ForeColor=Dim;status.Font=new Font("Microsoft YaHei UI",8.5F);status.Text="";page1.Controls.Add(status);
  Button go=MakeButton("开始安装",true,415,288,120);Button cancel=MakeButton("取消",false,311,288,92);go.Height=cancel.Height=36;
  page1.Controls.Add(go);page1.Controls.Add(cancel);f.Controls.Add(page1);

  Panel page2=new Panel();page2.SetBounds(1,60,558,338);page2.BackColor=Bg;page2.Visible=false;
  Label ok=MakeLabel("安装完成",17F,true,Ink);ok.Left=23;ok.Top=23;page2.Controls.Add(ok);
  Label okHint=MakeLabel("Arena Worker 已准备就绪",9F,false,Accent);okHint.Left=23;okHint.Top=66;page2.Controls.Add(okHint);
  Surface complete=new Surface();complete.SetBounds(23,106,512,70);page2.Controls.Add(complete);
  Label okPath=new Label();okPath.SetBounds(14,22,484,24);okPath.AutoEllipsis=true;okPath.ForeColor=Ink;okPath.Font=new Font("Microsoft YaHei UI",9F);okPath.BackColor=Card;complete.Controls.Add(okPath);
  Button run=MakeButton("打开 Arena Worker",true,23,200,176);Button guide=MakeButton("使用指南",false,211,200,120);run.Height=guide.Height=36;page2.Controls.Add(run);page2.Controls.Add(guide);
  Label finished=MakeLabel("扩展安装、模型筛选和本地 MCP 的说明都在指南里。",9F,false,Dim);finished.AutoSize=false;finished.SetBounds(23,246,398,80);page2.Controls.Add(finished);
  Button done=MakeButton("完成",false,443,288,92);done.Height=36;page2.Controls.Add(done);f.Controls.Add(page2);

  string installedDest="",errorDetails="";
  bool busy=false;CancellationTokenSource installation=null;
  Surface errorPanel=new Surface();errorPanel.SetBounds(23,140,512,132);errorPanel.Visible=false;
  Label errorHeading=MakeLabel("安装未完成",10F,true,Color.FromArgb(232,167,160));errorHeading.Left=14;errorHeading.Top=12;errorHeading.BackColor=Card;errorPanel.Controls.Add(errorHeading);
  Label errorText=new Label();errorText.SetBounds(14,40,484,58);errorText.ForeColor=Ink;errorText.BackColor=Card;errorText.Font=new Font("Microsoft YaHei UI",9F);errorText.AutoEllipsis=true;errorPanel.Controls.Add(errorText);
  LinkLabel copyError=new LinkLabel();copyError.Text="复制错误详情";copyError.SetBounds(14,104,150,22);copyError.LinkColor=Accent;copyError.ActiveLinkColor=Ink;copyError.BackColor=Card;errorPanel.Controls.Add(copyError);page1.Controls.Add(errorPanel);
  copyError.Click+=delegate{try{Clipboard.SetText(errorDetails);copyError.Text="已复制";}catch{copyError.Text="复制失败，请重试";}};
  Action<Exception> showError=delegate(Exception e){errorDetails=e.ToString();errorText.Text=e is PathTooLongException?"安装路径过长，请选择较短的目录，例如 D:\\Arena Worker。":e is UnauthorizedAccessException?"没有权限写入这个文件夹，请选择当前用户可写的安装位置。":e.Message;errorPanel.Visible=true;errorPanel.BringToFront();copyError.Text="复制错误详情";};
  Action<string> completionError=delegate(string text){finished.ForeColor=Color.FromArgb(232,167,160);finished.Text=text;};
  bool uiTest=args.Length==2&&args[0]=="--test-ui-install";
  if(uiTest)path.Text=args[1];
  close.Click+=delegate{if(!busy)f.Close();};
  f.FormClosing+=(o,e)=>{e.Cancel=busy;};
  browse.Click+=delegate{using(var d=new FolderBrowserDialog{Description="选择安装目录的上级文件夹，将在其中创建 Arena Worker"})if(d.ShowDialog()==DialogResult.OK)path.Text=Path.Combine(d.SelectedPath,"Arena Worker");};
  cancel.Click+=delegate{if(busy){installation.Cancel();cancel.Enabled=false;status.Text="正在取消并清理临时文件…";}else f.Close();};
  go.Click+=async delegate{
   var dest=path.Text.Trim();errorPanel.Visible=false;
   if(!Path.IsPathRooted(dest)||dest.Contains("\"")||Path.GetPathRoot(dest)==dest){showError(new IOException("请输入完整的安装文件夹路径。"));return;}
   installation=new CancellationTokenSource();busy=true;close.Enabled=false;go.Enabled=browse.Enabled=path.Enabled=false;cancel.Enabled=true;cancel.Text="取消安装";go.Text="正在安装…";bar.Value=0;bar.Visible=true;
   var progress=new Progress<InstallProgress>(p=>{bar.Value=p.Percent;status.Text=p.Phase+"\r\n"+p.Percent+"%";});
   try{
    string warning=await Task.Run(()=>Install(dest,uiTest,progress,installation.Token));
    installedDest=dest;okPath.Text=dest;
    if(!String.IsNullOrEmpty(warning)){finished.Text=warning;}
    page1.Visible=false;page2.Visible=true;
   }catch(OperationCanceledException){status.Text="安装已取消，临时文件已清理。";bar.Visible=false;}
   catch(Exception e){bar.Visible=false;status.Text="";showError(e);}
   finally{busy=false;close.Enabled=true;go.Enabled=browse.Enabled=path.Enabled=cancel.Enabled=true;cancel.Text="取消";go.Text=errorPanel.Visible?"重试":"开始安装";installation.Dispose();installation=null;}
  };
  done.Click+=delegate{f.Close();};
  run.Click+=delegate{
   try{
    ProcessStartInfo ps=new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe"),"-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \""+Path.Combine(installedDest,"launch.ps1")+"\"");
    ps.UseShellExecute=false;ps.CreateNoWindow=true;ps.WorkingDirectory=installedDest;
    Process.Start(ps);
   }catch(Exception e){completionError("启动失败："+e.Message);return;}
   f.Close();
  };
  guide.Click+=delegate{
   try{Process.Start(new ProcessStartInfo(Path.Combine(installedDest,@"desktop\guide.html")){UseShellExecute=true});}
   catch(Exception e){completionError("打开使用指南失败："+e.Message);}
  };
  f.AcceptButton=go;f.CancelButton=cancel;f.ActiveControl=go;
  float uiScale;using(Graphics screen=Graphics.FromHwnd(IntPtr.Zero))uiScale=0.86F*screen.DpiX/96F;
  CompactControls(f,uiScale);
  f.ClientSize=new Size((int)Math.Round(560*uiScale),(int)Math.Round(400*uiScale));
  f.ResumeLayout(true);
  try{using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("payload")){if(stream==null)throw new InvalidDataException("安装包缺少程序文件。");using(var zip=new ZipArchive(stream,ZipArchiveMode.Read))ValidatePayload(zip);}}catch(Exception e){showError(e);go.Enabled=false;}
  if(uiTest&&go.Enabled)f.Shown+=delegate{go.PerformClick();};
  Application.Run(f);return 0;
 }
}
