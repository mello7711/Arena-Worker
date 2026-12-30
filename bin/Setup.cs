using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
[assembly: AssemblyProduct("Arena Worker")]
[assembly: AssemblyTitle("Arena Worker Setup")]
[assembly: AssemblyDescription("Arena Worker 安装向导")]
class Setup {
 static readonly Color Bg=Color.FromArgb(252,250,248),Ink=Color.FromArgb(46,43,41),Dim=Color.FromArgb(107,98,91),Accent=Color.FromArgb(47,107,85),Line=Color.FromArgb(232,230,227);
 static string AppVersion(){Version v=Assembly.GetExecutingAssembly().GetName().Version;return v==null?"":(v.Major+"."+v.Minor+"."+Math.Max(0,v.Build));}
 static void Install(string dest,bool test){
  dest=Path.GetFullPath(dest);
  if(Directory.Exists(dest)&&Directory.GetFileSystemEntries(dest).Length>0) throw new IOException("请选择一个空文件夹，避免覆盖旧版和个人数据。");
  var temp=Directory.CreateDirectory(Path.Combine(Path.GetTempPath(),"Arena-"+Guid.NewGuid())).FullName;
  try {
   using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("payload"))
   using(var zip=new ZipArchive(stream,ZipArchiveMode.Read))zip.ExtractToDirectory(temp);
   var file=Path.Combine(temp,@"ArenaWorker\install.ps1");
   var ps=new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe"),"-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+file+"\" -InstallDir \""+dest.TrimEnd('\\')+"\""+(test?" -NoShortcut":""));
   ps.UseShellExecute=false;ps.CreateNoWindow=true;ps.RedirectStandardError=true;
   using(var proc=Process.Start(ps)){var error=proc.StandardError.ReadToEnd();proc.WaitForExit();if(proc.ExitCode!=0)throw new IOException(error);}
   if(!File.Exists(Path.Combine(dest,@"desktop\mcp-runtime\bin\cloudflared.exe")))throw new IOException("cloudflared 文件缺失");
  } finally {Directory.Delete(temp,true);}
 }
 static Button MakeButton(string text,bool primary,int x,int y,int w){
  Button b=new Button();
  b.Text=text;b.Left=x;b.Top=y;b.Width=w;b.Height=38;
  b.FlatStyle=FlatStyle.Flat;b.UseVisualStyleBackColor=false;b.Cursor=Cursors.Hand;
  b.Font=new Font("Microsoft YaHei UI",10F,primary?FontStyle.Bold:FontStyle.Regular);
  if(primary){b.BackColor=Accent;b.ForeColor=Color.White;b.FlatAppearance.BorderSize=0;}
  else {b.BackColor=Color.White;b.ForeColor=Ink;b.FlatAppearance.BorderSize=1;b.FlatAppearance.BorderColor=Line;}
  return b;
 }
 static Label MakeLabel(string text,float size,bool bold,Color color){
  Label l=new Label();
  l.Text=text;l.AutoSize=true;l.ForeColor=color;l.BackColor=Color.Transparent;
  l.Font=new Font("Microsoft YaHei UI",size,bold?FontStyle.Bold:FontStyle.Regular);
  return l;
 }
 [STAThread] static int Main(string[] args){
  if(args.Length==2&&args[0]=="--test-install"){try{Install(args[1],true);return 0;}catch(Exception e){Console.Error.WriteLine(e);return 1;}}
  Application.EnableVisualStyles();
  Application.SetCompatibleTextRenderingDefault(false);
  Form f=new Form();
  f.Text="安装 Arena Worker";f.ClientSize=new Size(600,400);
  f.StartPosition=FormStartPosition.CenterScreen;f.FormBorderStyle=FormBorderStyle.FixedDialog;
  f.MaximizeBox=false;f.MinimizeBox=false;f.BackColor=Bg;f.ForeColor=Ink;
  f.Font=new Font("Microsoft YaHei UI",10F);
  f.AutoScaleDimensions=new SizeF(96F,96F);f.AutoScaleMode=AutoScaleMode.Dpi;
  try{f.Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);}catch{}
  Panel header=new Panel();header.Left=0;header.Top=0;header.Width=600;header.Height=88;header.BackColor=Color.White;
  header.Paint+=delegate(object s,PaintEventArgs pe){using(Pen p=new Pen(Line))pe.Graphics.DrawLine(p,0,header.Height-1,header.Width,header.Height-1);};
  try{PictureBox ico=new PictureBox();ico.Left=24;ico.Top=20;ico.Width=48;ico.Height=48;ico.SizeMode=PictureBoxSizeMode.Zoom;ico.Image=Icon.ExtractAssociatedIcon(Application.ExecutablePath).ToBitmap();header.Controls.Add(ico);}catch{}
  Label t1=MakeLabel("Arena Worker",18F,true,Ink);t1.Left=86;t1.Top=16;header.Controls.Add(t1);
  Label t2=MakeLabel("安装向导 · 版本 "+AppVersion(),9.5F,false,Dim);t2.Left=88;t2.Top=54;header.Controls.Add(t2);
  f.Controls.Add(header);

  Panel page1=new Panel();page1.Left=0;page1.Top=88;page1.Width=600;page1.Height=312;page1.BackColor=Bg;
  Label l1=MakeLabel("选择安装位置",12F,true,Ink);l1.Left=24;l1.Top=18;page1.Controls.Add(l1);
  TextBox path=new TextBox();path.Left=24;path.Top=54;path.Width=444;path.Font=new Font("Microsoft YaHei UI",10F);path.BackColor=Color.White;path.BorderStyle=BorderStyle.FixedSingle;
  path.Text=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"Programs\Arena Worker");page1.Controls.Add(path);
  Button browse=MakeButton("浏览…",false,480,51,96);browse.Height=34;page1.Controls.Add(browse);
  Label info=new Label();info.Left=24;info.Top=98;info.Width=552;info.Height=78;info.ForeColor=Dim;info.Font=new Font("Microsoft YaHei UI",9.5F);
  info.Text="随应用自动安装 Cloudflare Tunnel 客户端（cloudflared）。\r\n不会注册系统服务；需要公网访问时，请在「本地 MCP」中开启。\r\n安装完成后可从桌面快捷方式启动，关闭窗口会最小化到托盘并在后台保持本地 MCP 在线。";
  page1.Controls.Add(info);
  ProgressBar bar=new ProgressBar();bar.Left=24;bar.Top=190;bar.Width=552;bar.Height=8;bar.Style=ProgressBarStyle.Marquee;bar.Visible=false;page1.Controls.Add(bar);
  Label status=new Label();status.Left=24;status.Top=204;status.Width=552;status.Height=24;status.ForeColor=Dim;status.Font=new Font("Microsoft YaHei UI",9.5F);status.Text="";page1.Controls.Add(status);
  Button go=MakeButton("开始安装",true,446,250,130);
  Button cancel=MakeButton("取消",false,344,250,94);
  page1.Controls.Add(go);page1.Controls.Add(cancel);
  f.Controls.Add(page1);

  Panel page2=new Panel();page2.Left=0;page2.Top=88;page2.Width=600;page2.Height=312;page2.BackColor=Bg;page2.Visible=false;
  Label ok=MakeLabel("安装完成",16F,true,Accent);ok.Left=24;ok.Top=26;page2.Controls.Add(ok);
  Label okHint=MakeLabel("Arena Worker 已安装到：",9.5F,false,Dim);okHint.Left=24;okHint.Top=78;page2.Controls.Add(okHint);
  Label okPath=new Label();okPath.Left=24;okPath.Top=102;okPath.Width=552;okPath.Height=24;okPath.AutoEllipsis=true;okPath.ForeColor=Ink;okPath.Font=new Font("Microsoft YaHei UI",10F);page2.Controls.Add(okPath);
  Button run=MakeButton("打开 Arena Worker",true,24,162,170);
  Button guide=MakeButton("查看使用指南",false,206,162,140);
  Button done=MakeButton("完成",true,456,250,120);
  page2.Controls.Add(run);page2.Controls.Add(guide);page2.Controls.Add(done);
  f.Controls.Add(page2);

  string installedDest="";
  bool busy=false;
  f.FormClosing+=(o,e)=>{e.Cancel=busy;};
  browse.Click+=delegate{using(var d=new FolderBrowserDialog{Description="选择安装目录的上级文件夹，将在其中创建 Arena Worker"})if(d.ShowDialog()==DialogResult.OK)path.Text=Path.Combine(d.SelectedPath,"Arena Worker");};
  cancel.Click+=delegate{f.Close();};
  go.Click+=async delegate{
   var dest=path.Text.Trim();
   if(!Path.IsPathRooted(dest)||dest.Contains("\"")||Path.GetPathRoot(dest)==dest){MessageBox.Show(f,"请输入完整的文件夹路径。");return;}
   busy=true;go.Enabled=browse.Enabled=path.Enabled=cancel.Enabled=false;go.Text="正在安装…";bar.Visible=true;status.Text="正在解压并复制文件，请稍候…";
   try{
    await Task.Run(()=>Install(dest,false));
    busy=false;installedDest=dest;okPath.Text=dest;
    page1.Visible=false;page2.Visible=true;
   }catch(Exception e){
    busy=false;bar.Visible=false;status.Text="";
    go.Enabled=browse.Enabled=path.Enabled=cancel.Enabled=true;go.Text="重试";
    MessageBox.Show(f,e.Message,"安装未完成");
   }
  };
  done.Click+=delegate{f.Close();};
  run.Click+=delegate{
   try{
    ProcessStartInfo ps=new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,@"WindowsPowerShell\v1.0\powershell.exe"),"-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \""+Path.Combine(installedDest,"launch.ps1")+"\"");
    ps.UseShellExecute=false;ps.CreateNoWindow=true;ps.WorkingDirectory=installedDest;
    Process.Start(ps);
   }catch(Exception e){MessageBox.Show(f,"启动失败："+e.Message);}
   f.Close();
  };
  guide.Click+=delegate{
   try{Process.Start(new ProcessStartInfo(Path.Combine(installedDest,@"desktop\guide.html")){UseShellExecute=true});}
   catch(Exception e){MessageBox.Show(f,"打开使用指南失败："+e.Message);}
  };
  Application.Run(f);return 0;
 }
}
