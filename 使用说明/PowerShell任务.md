# PowerShell 执行与长任务

本页功能从 v2.0.2 起提供，v2.0.1 及更早安装包不包含。

`PowerShell` 保留 command、timeout、max_output 参数，增加 yield_ms（默认 2000 毫秒，最多 10000）。返回文本内是 JSON：state、jobId、pid、stdout、stderr、exitCode、noOutput、truncated、elapsedMs。

- state 为 running 时，用 `PowerShellJob` 传入 jobId 查询；action 为 cancel 时取消该任务。查询不会重新执行命令。
- timeout 是执行上限，默认 300 秒，最多 3600 秒，同时受令牌到期时间限制。超时会终止任务进程树，state 为 timed_out，保留已经产生的输出。命令可能已部分完成，不要自动重试。
- stdout 和 stderr 分开返回。noOutput 只表示没有打印内容，不证明程序启动或任务成功。
- 使用脚本文件时写 `& '完整脚本路径.ps1'`。中文脚本应保存为 UTF-8 BOM，以兼容 Windows PowerShell 5。
- 启动外部程序请用 `Start-Process -PassThru -ErrorAction Stop`，再检查 PID。需要等待退出时，PowerShell 5 可先读取进程对象 Handle，再调用 WaitForExit，最后检查 ExitCode；不能仅凭 Start-Process 没有报错判断程序功能正常。

任务结果只在当前网关内存中保存，完成十分钟后清理；重启后不可查询。单次输出会限制长度并标记截断。最多同时运行四项任务。

执行仍通过原有授权和高危审批。查询绑定原令牌及目录范围；吊销令牌、改变目录范围或停止网关会取消相关任务。关闭审批不会取消目录限制或令牌有效期。
