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
[assembly: AssemblyVersion("1.1.1.0")]
class Setup {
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
 [STAThread] static int Main(string[] args){
  if(args.Length==2&&args[0]=="--test-install"){try{Install(args[1],true);return 0;}catch(Exception e){Console.Error.WriteLine(e);return 1;}}
  Application.EnableVisualStyles();
  var f=new Form{Text="安装 Arena Worker",ClientSize=new Size(548,245),StartPosition=FormStartPosition.CenterScreen,FormBorderStyle=FormBorderStyle.FixedDialog,MaximizeBox=false,Font=new Font("Microsoft YaHei UI",10),Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath)};
  var title=new Label{Text="选择安装位置",Left=24,Top=20,Width=480,Height=36,Font=new Font(f.Font.FontFamily,15,FontStyle.Bold)};
  var path=new TextBox{Left=24,Top=69,Width=408,Text=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"Programs\Arena Worker")};
  var browse=new Button{Text="浏览…",Left=442,Top=66,Width=82,Height=32};
  var info=new Label{Left=24,Top=114,Width=510,Height=64,Text="随应用自动安装 Cloudflare Tunnel 客户端（cloudflared）。\n不会注册系统服务。需要公网访问时，请在「本地 MCP」中开启。"};
  var go=new Button{Text="开始安装",Left=394,Top=188,Width=130,Height=36};
  browse.Click+=delegate{using(var d=new FolderBrowserDialog{Description="选择安装目录的上级文件夹，将在其中创建 Arena Worker"})if(d.ShowDialog()==DialogResult.OK)path.Text=Path.Combine(d.SelectedPath,"Arena Worker");};
  bool busy=false;
  f.FormClosing+=(o,e)=>{e.Cancel=busy;};
  go.Click+=async delegate{
   var dest=path.Text.Trim();
   if(!Path.IsPathRooted(dest)||dest.Contains("\"")||Path.GetPathRoot(dest)==dest){MessageBox.Show("请输入完整的文件夹路径。");return;}
   busy=true;go.Enabled=browse.Enabled=path.Enabled=false;go.Text="正在安装…";
   try{await Task.Run(()=>Install(dest,false));MessageBox.Show(f,"安装完成，可从桌面启动 Arena Worker。\n"+dest);busy=false;f.Close();}
   catch(Exception e){MessageBox.Show(f,e.Message,"安装未完成");busy=false;go.Enabled=browse.Enabled=path.Enabled=true;go.Text="重试";}
  };
  f.Controls.AddRange(new Control[]{title,path,browse,info,go});Application.Run(f);return 0;
 }
}
