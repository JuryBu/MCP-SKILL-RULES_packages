## 脚本直接返回媒体

仅在允许把指定片段发给当前对话时，给 sandbox_exec 或 sandbox_batch 的对应单项设置 media:true。旧客户端可在 Python 或 PowerShell 代码首行写 # sandbox:media，在 Node 写 // sandbox:media。普通文字输出不会触发预览。将 cwd 设为本地素材目录，以下路径相对于脚本运行目录，不能指向工作目录外、网址或共享盘。需要本机 FFmpeg 与 FFprobe，不启动播放器或额外模型。

- Python：import sandbox；用 sandbox.emit_image("图.png")、sandbox.emit_audio("声音.wav", start=1, end=3)、sandbox.emit_video("演示.mp4", start=1, end=3, frames=2)。可选 audio_format="auto"|"wav"|"mp3"。
- Node：用 sandbox.emitImage("图.png")、sandbox.emitAudio("声音.wav",{start:1,end:3})、sandbox.emitVideo("演示.mp4",{start:1,end:3,frames:2})。可选 audioFormat:"auto"|"wav"|"mp3"。
- PowerShell：& $env:SANDBOX_MEDIA_EXE --emit-media video 演示.mp4 1 3 2 [auto|wav|mp3]（若为 audio 传第 6 参格式，第 5 位帧数传 0 占位）。命令模式也可显式使用同一可执行文件；Node 外部脚本可 require(process.env.SANDBOX_MEDIA_NODE)。

时间单位为秒，默认单次窗口 10 秒（显式指定 end 可扩至最长 30 秒，仍严守 1 MiB 响应预算；超出请分段）。单音频 6 秒内且响应预算充裕时默认 24 kHz 无损 PCM WAV，>6 秒（含默认 10 秒窗与 30 秒长窗）、低预算响应或带画面视频伴音默认带完整 Xing/Info 索引的 24 kHz 96k MP3（确保时长估算精确，10 秒内编码失败可降级为 24kHz WAV；显式指定 audio_format="wav" 单次最长 10 秒）。静态图从 1920px 起优先保留 PNG/高质 WebP（含透明通道），视频默认 3 帧（0～4 帧，0 只取声音）从 1280px 起（单帧充裕时可至 1920px）逐级按预算适配，缩图、截短、少帧或跨格式转换均在摘要与 structuredContent.media 中明示。MCP content 中的 image 和 audio 才是画面和声音，structuredContent.media 用 contentIndex（从 0 开始）标明位置，批量另有 taskIndex；检查 start、end、truncated、resized、width/height、sampleRate 和 mediaComplete。请勿只读 structuredContent 或文件路径，也不要把 base64 data 打印成文本；在 Codex 代码模式（functions.exec）下需遍历 result.content，按 block.type 分别调用 audio(block) 与 image(block) 转交模型。若宿主只显示文字，不能推断模型已收到声音；请用支持原生媒体的入口，不要把编码字符串当作试听结果。
