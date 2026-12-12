## 脚本直接返回媒体

仅在允许把指定片段发给当前对话时，给 sandbox_exec 或 sandbox_batch 的对应单项设置 media:true。旧客户端可在 Python 或 PowerShell 代码首行写 # sandbox:media，在 Node 写 // sandbox:media。普通文字输出不会触发预览。将 cwd 设为本地素材目录，以下路径相对于脚本运行目录，不能指向工作目录外、网址或共享盘。需要本机 FFmpeg 与 FFprobe，不启动播放器或额外模型。

- Python：import sandbox；用 sandbox.emit_image("图.png")、sandbox.emit_audio("声音.wav", start=1, end=3)、sandbox.emit_video("演示.mp4", start=1, end=3, frames=2)。
- Node：用 sandbox.emitImage("图.png")、sandbox.emitAudio("声音.wav",{start:1,end:3})、sandbox.emitVideo("演示.mp4",{start:1,end:3,frames:2})。
- PowerShell：& $env:SANDBOX_MEDIA_EXE --emit-media video 演示.mp4 1 3 2。命令模式也可显式使用同一可执行文件；Node 外部脚本可 require(process.env.SANDBOX_MEDIA_NODE)。

时间单位为秒，视频 0～4 帧，默认 3 帧，0 只取声音。音视频单次最长 10 秒；长片段应分段。MCP content 中的 image 和 audio 才是画面和声音，structuredContent.media 用 contentIndex（从 0 开始）标明位置，批量另有 taskIndex；检查 start、end、truncated 和 mediaComplete。若宿主只显示文字，不能推断模型已收到声音；请用支持原生媒体的入口，不要把编码字符串当作试听结果。
