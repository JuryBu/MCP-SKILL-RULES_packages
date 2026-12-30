# Antigravity Media Guard (`agy-media-guard`)

高保真、面向未来兼容的 Antigravity 2.0 `PreToolUse` 钩子（纯 Rust 静态单二进制）。

## 解决什么问题

Antigravity 2.0 的 `read_file` 在每轮推理时会重复上传当前未压缩上下文里引用的本地媒体二进制，且 `AudioOptions`（`StartTime` / `EndTime`）底层不会在本地物理裁切音频，而是把整首几十 MB 的原音频重复写入 `.tempmediaStorage` 并在每轮重传，极易把单请求 `~64 MiB` 内联媒体预算顶满，拖慢 TTFT 至几十秒并推高内存。

本钩子在 `PreToolUse` 拦截 `read_file`，以**不牺牲画质与听感质量**为前提自动透明完成物理真裁切与原分辨率无损优先瘦身，原文件纹丝不动、零改变对话习惯、无需重启 Antigravity。

## 核心策略（保质量、零打扰、严守 Fail-Open）

| 模态 | 触发阈值 | 处理策略 |
|---|---|---|
| **普通文本 / 代码 / PDF** | 任意 | 按扩展名秒级短路放行（`~2–5 ms`） |
| **有损音频（MP3/M4A/AAC/OPUS）** | 有窗口且 `> 1.5 MiB`，或无窗口且超 5 分钟 | 优先 `ffmpeg -c:a copy` **100% 原始比特零损直切**；普通码率/短段省幅不足直接放行绝不二次有损重编码；仅对超高码率超长段（`>=224 kbps` 且直切仍 `> 2.5 MiB`）透明压至 `192 kbps` MP3；OGG 走精确切片 |
| **无损巨音频（WAV/FLAC/AIFF/ALAC）** | 有窗口且 `> 1.5 MiB`，或无窗口 `> 2 MiB` | 按原声道与合法 MPEG 采样率（保 16k/44.1k/48k、96k 整数倍降 48k）物理裁切，编码为透明级 **192kbps 立体声 MP3** |
| **大图片（PNG/JPG/BMP/TIFF）** | `> 400 KiB`（单帧静态图，自动跳过 APNG/多帧动图） | **100% 保留原分辨率**；PNG/BMP 先试数学无损 WebP，否则高保真 `q=90` WebP 择优 |
| **大视频（MP4/WebM/MOV/MKV）** | 显式窗口且 `> 1.5 MiB`（无窗口 `> 8 MiB`）且窗口显著短于全片（纯 `transcript` 跳过） | 帧精确、视觉无损截段（`libx264 -crf 18 -preset veryfast` + 自动偶数填充 + 低码率代理片防膨大）；`ContentLayers=["frames"]` 自动去音轨（`-an`） |

- **原时间轴防错位与前向透传**：音频/视频切片文件名自动标明原区间（如 `a_<hash>__agyslice_15000ms_to_30000ms.mp3`）；`overwrite` 从原参数克隆，完整保留顶层与嵌套对象中的所有未来未知字段；未显式传 `AudioOptions` / `VideoOptions` 或调用 `view_file` 时绝不凭空注入选项。
- **防套娃、TTL 保护与自动滚清**：命中缓存目录或 `__agyslice_` / `__agyslim_` 标记直接跳过；缓存统一落于 `%LOCALAPPDATA%\agy-media-guard\cache`，命中刷新 `mtime` 且每次惰性 GC 严格豁免当次返回路径（彻底杜绝过期瞬间被删致 ENOENT）。
- **Strict Fail-Open & 零孤儿进程**：Release 构建保留 panic unwind 兜底，单次调用受统一 14s 总预算约束（远低于 `hooks.json` 20s 上限），Windows 下通过原生 Job Object (`KILL_ON_JOB_CLOSE`) 绑定子进程树，超时/无 `ffmpeg`/非法参数/任何异常均自动清干净子进程并静默返回 `{}` 原样放行。

## 面向未来谷歌官方修复的兼容开关

无需改代码，任选以下一种方式即可秒级分模态退让或彻底关闭：

1. **环境变量紧急总开关**：设置 `AGY_MEDIA_GUARD_DISABLE=1`；
2. **分模态或版本自动让路**（可选配置文件 `~/.gemini/config/media-guard.json`，兼容 UTF-8 BOM，原生 Win32 零子进程读取 Antigravity 版本号并遵循 SemVer 预发布优先级）：
   ```json
   {
     "enabled": true,
     "disable_from_antigravity_version": null,
     "audio": { "enabled": true, "disable_from_antigravity_version": "2.46.0" },
     "image": { "enabled": true },
     "video": { "enabled": true }
   }
   ```
   当官方某版修好 `AudioOptions` 本地裁切后，只需把 `audio.enabled` 改 `false` 或填上修复版本号即可自动让路。
3. **Hooks 原生开关或一键回退**：在 `~/.gemini/config/hooks.json` 中将 `"antigravity-media-guard"` 设 `"enabled": false`，或运行备份目录中的独立 `restore.ps1 -Apply` 一键回退（若安装后用户又改过 `hooks.json`，默认会预警拒覆，需显式加 `-Force`）。

## 安装与运维命令

```powershell
# 预检（不改动任何线上文件）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DryRun

# 安装到 ~/.gemini/bin/agy-media-guard.exe 并安全合并注册 ~/.gemini/config/hooks.json（自动生成独立备份与回退脚本）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1

# 查看运行状态、版本号识别与配置告警
~/.gemini/bin/agy-media-guard.exe --status

# 立即清理过期切片缓存
~/.gemini/bin/agy-media-guard.exe --cleanup
```
