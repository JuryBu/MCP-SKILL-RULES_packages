# Antigravity 2.0 Rules 部署说明

## 一、四变体组件架构与「常驻核心 + 按需专题 + 工具手册」拆分

Antigravity 2.0（`oneharness` 架构）对规则文件有两道硬性限制：

1. **单规则文件字节硬上限 `24,000 bytes`**：超出部分按行静默截断（旧版 1.x 单体 `45 KB` 模板在 2.0 下后半截工具规范会被截断丢失）。
2. **全局常驻规则总预算 `20,000 tokens`**：超出时整份常驻规则会被降级为路径指针，不再每轮自动注入。

因此，本目录对齐 Codex 规则体系，将 Antigravity 2.0 规则拆分为 **人格与角色组件（`catgirl` / `neutral` + `core` + `training`）+ `variants/` 四变体清单（`catgirl`/`neutral`/`training`/`training-neutral`）+ 6 份事件驱动按需专题（5 份通用 + 1 份训练机专属）+ 1 份工具与环境按需 Skill + 仓库外私有覆盖示例**（注：变体清单目录命名为 `variants/` 以兼容整仓 `Test-CodexToolkit.ps1` 的目录白名单）：

| 仓库模板 / 组件路径 | 本机目标安装路径 / 作用 | 加载机制与预算要求 |
|---|---|---|
| `variants/catgirl.profile.json` | 猫娘搭档版构建清单（`audienceMode: "catgirl"`, `machineRole: "universal"`） | 拼装 `components/catgirl.template.md` + `components/core.template.md`，按受众词转换规则渲染全部输出 |
| `variants/neutral.profile.json` | 通用无猫娘版构建清单（`audienceMode: "neutral"`, `machineRole: "universal"`） | 拼装 `components/neutral.template.md` + `components/core.template.md`，全部 7 份产物 100% 零猫娘/主人/喵/颜文字 |
| `variants/training.profile.json` | 训练机猫娘搭档版构建清单（`audienceMode: "catgirl"`, `machineRole: "training"`） | 拼装 `catgirl + core + training`（含 `guidance/training-machine.md` 共 8 份托管文件），保持 `<= 18,000 B` 健康呼吸区 |
| `variants/training-neutral.profile.json` | 训练机通用无猫娘版构建清单（`audienceMode: "neutral"`, `machineRole: "training"`） | 拼装 `neutral + core + training`（含 `guidance/training-machine.md` 共 8 份托管文件），100% 零猫娘隔离 |
| `components/catgirl.template.md` | 猫娘搭档版头部、专题入口表与第一节人格/语流/逆风锚定 | 由 `Build-AntigravityRulesProfile.ps1` 按清单拼装 |
| `components/neutral.template.md` | 通用中性工程搭档版头部、专题入口表与第一节清晰沟通/反模式 | 由 `Build-AntigravityRulesProfile.ps1` 按清单拼装 |
| `components/core.template.md` | 共享核心第二至第七节（中性底稿：近况、`update_steps`、调度、多模态原生直读、工具路由） | 由构建脚本按 `audienceMode` 渲染为 `GEMINI.md` 后半段 |
| `components/training.template.md` | 训练机角色与条件式训练模式第八节（去隐私，`local_role=training`、跨机同宿主直联与无伙伴单端降级） | 由 `training` / `training-neutral` 变体拼入 `GEMINI.md` 末尾 |
| `GEMINI.template.md` | `%USERPROFILE%\.gemini\GEMINI.md`（单文件手工兼容镜像） | 与 `Build-AntigravityRulesProfile.ps1 -Profile catgirl -KeepTemplatePlaceholders` 输出逐字节一致；替换 `<USER>` 后须严格 **`< 24,000 bytes`** |
| `guidance/training-machine.template.md` | `%USERPROFILE%\.gemini\guidance\training-machine.md`（仅训练机变体安装） | 条件式训练机手册（收包身份门、单写者恢复、交流核心三层分验、双机同账号对照排障与参数化署名，`< 24,000 bytes`） |
| `guidance/engineering-workflow.template.md` | `%USERPROFILE%\.gemini\guidance\engineering-workflow.md` | 十几分钟起步持续任务、协作大任务、双端配对或安排独立双审前按需读取（`< 24,000 bytes`） |
| `guidance/communication-bridges.template.md` | `%USERPROFILE%\.gemini\guidance\communication-bridges.md` | 调 `communication-core`、跨端协同与外部 IM 回信前按需读取（`< 24,000 bytes`） |
| `guidance/design-writing.template.md` | `%USERPROFILE%\.gemini\guidance\design-writing.md` | 前端、3D、海报、PPT、正式文书创作前按需读取（中性底稿） |
| `guidance/web-visual.template.md` | `%USERPROFILE%\.gemini\guidance\web-visual.md` | 多模态原生直读（图/视频/音频/大 PDF 切页）、浏览器交互、登录墙与 `file://` 预览前按需读取 |
| `guidance/maintenance-upgrades.template.md` | `%USERPROFILE%\.gemini\guidance\maintenance-upgrades.md` | 改配置、写回退脚本、本地 Git 提交与共享仓脱敏同步前按需读取 |
| `skills/tools-reference/SKILL.template.md` | `%USERPROFILE%\.gemini\antigravity\skills\tools-reference\SKILL.md` | 调 Lazy MCP、`sandbox_launch`、`10 KiB` 落盘、跨端读原文、`swarm` 覆盖、`workflow_gate.py` 与 `512k/5m0s` 压缩前按需读取（`< 24,000 bytes`） |
| `scripts/workflow_gate.py` | `%USERPROFILE%\.gemini\antigravity\skills\tools-reference\scripts\workflow_gate.py` | 纯 Python 3.9 标准库长程抗压缩体检与交付硬验票工具（四变体均自动分发，零三方依赖） |
| `local-care.example.md` | `%USERPROFILE%\.gemini\guidance\personal-care.local.md`（可选） | **仅在仓库外自建**；存放个人偏好、通知路由、作息与私有素材库路径，严禁入 Git（构建/安装脚本拒收直接传入示例原件） |
| *(仓库外可选自建，无公开模板)* | `%USERPROFILE%\.gemini\guidance\account-status.local.md`（可选） | 若本机装有本地只读账号/步数监控 CLI，可在仓库外自建私有专题供 `GEMINI.md` 入口按需引用，严禁入 Git |

---

## 二、一键构建、安装与自动化门禁（推荐，PowerShell 5.1+）

在仓库根目录执行以下一键命令，即可按需选择 **通用版（`catgirl` / `neutral`）** 或 **训练机版（`training` / `training-neutral`）**，自动完成路径占位符替换、受众词转换、纯 LF 无 BOM 写入、每文件 `< 24,000 bytes` 硬校验、旧文件 SHA256 备份与原子安装（默认保护已存在的 `guidance\personal-care.local.md` 与 `guidance\account-status.local.md` 不被覆盖或删除）：

```powershell
# 1. 一键安装猫娘搭档版 / 训练机猫娘版到 %USERPROFILE%\.gemini（默认备份旧文件并保护私有 .local.md）
.\install\Install-AntigravityRulesProfile.ps1 -Profile catgirl
.\install\Install-AntigravityRulesProfile.ps1 -Profile training

# 2. 一键安装通用无猫娘工程搭档版 / 训练机通用无猫娘版到 %USERPROFILE%\.gemini
.\install\Install-AntigravityRulesProfile.ps1 -Profile neutral
.\install\Install-AntigravityRulesProfile.ps1 -Profile training-neutral

# 3. 附带本机仓库外私有陪伴配置一起安装（严禁直接传 local-care.example.md）
.\install\Install-AntigravityRulesProfile.ps1 -Profile catgirl -LocalCarePath "D:\private\personal-care.local.md"

# 4. 仅离线构建到指定目录审阅差异（可选 -KeepTemplatePlaceholders 保留 C:/Users/<USER> 占位符）
.\install\Build-AntigravityRulesProfile.ps1 -Profile training -OutputDirectory "$env:TEMP\agy-training-preview"

# 5. 运行四变体自动化门禁测试（实测 catgirl/neutral/training/training-neutral 构建、隔离安装与回退、20/30 字符含空格极限膨胀 <= 18,000 B、人格隔离、逐字一致、反旧毒句复辟与三层解码脱敏；Windows 干净克隆建议带 -c core.autocrlf=false 保持纯 LF）
.\install\Test-AntigravityRulesProfiles.ps1
```

> **双机 `local_role` / `machineRole` 说明**：通用配置 `catgirl` / `neutral` 设 `"machineRole": "universal"`；训练机专用配置 `training` / `training-neutral` 设 `"machineRole": "training"`，自动拼入去隐私训练机角色块并安装 `guidance/training-machine.md`（训练机部署始终排除开发机专用本地代理脚本与 `antigravity-model-*`，私有群号/对话 ID/个人偏好仅保留在仓库外 `personal-care.local.md`）。

---

## 三、离线预览与手工复制说明（PowerShell）

如需在不直接写入 `%USERPROFILE%\.gemini` 的情况下离线构建完整渲染结果逐文件审阅，或从离线目录手工复制，请统一先运行 `Build-AntigravityRulesProfile.ps1`（确保 `GEMINI.md` 与 `guidance\*.md`、`SKILL.md` 的受众称呼及 `交流近况.md` / `主人交流近况.md` 命名完全一致，避免主规则与按需专题称呼分裂）：

```powershell
$ErrorActionPreference = "Stop"
$PreviewDir = Join-Path $env:TEMP "agy-rules-manual-preview"
.\install\Build-AntigravityRulesProfile.ps1 -Profile catgirl -OutputDirectory $PreviewDir
Get-ChildItem -LiteralPath $PreviewDir -Recurse -File | Select-Object FullName, Length
```

> 注：仓库顶层保留的 `GEMINI.template.md` 为 `Build-AntigravityRulesProfile.ps1 -Profile catgirl -KeepTemplatePlaceholders` 的逐字节同步镜像，供单文件快速浏览参考；正式部署请优先使用第二节 `Install-AntigravityRulesProfile.ps1 -Profile catgirl|neutral|training|training-neutral`。

如需配置个人陪伴偏好、外部 IM 通知路由与本机私有素材库入口，可将 `local-care.example.md` 复制为 `%USERPROFILE%\.gemini\guidance\personal-care.local.md` 并在本机单独编辑。

---

## 四、接收方本地调整项、双机角色防撞与生效验证

1. **本地调整项与双机角色自知（`development` vs `training`）**：
   - **双机角色标记与训练机一键部署（`development` vs `training`）**：若同时维护开发机（`development`）与训练机（`training`），训练机可直接运行 `Install-AntigravityRulesProfile.ps1 -Profile training`（中性版 `-Profile training-neutral`）一键安装含 `local_role = training` 角色块与 `guidance\training-machine.md` 的 8 份托管文件（自动保留仓外私有 `personal-care.local.md` 与 `account-status.local.md`，继续排除开发机专用本地代理脚本与 `antigravity-model-*`）；开发机使用 `-Profile catgirl`（或 `neutral`）并在本地第七节/仓外 `.local.md` 标明 `local_role = development`，Git 提交分别使用 `[Antigravity/dev]` 与 `[Antigravity/training]` 正交双标。跨机优先同宿主点对点直联，伙伴对话关系仅限本机内部。
   - **风格切换与模型/MCP 列表**：通用机可随时重跑 `Install-AntigravityRulesProfile.ps1 -Profile catgirl|neutral` 无损切换猫娘版与中性版，**训练机须使用 `-Profile training|training-neutral` 切换**（避免丢失训练机角色块或遗留未管理的 `training-machine.md`；旧版均自动备份且私有 `.local.md` 原样保留）；并按实际订阅与 `templates/config.antigravity.example.json` 调整可用模型档位与 MCP 服务（未配 `exa` 时自动降级 `search_web`；启用 `communication-core` 时在私有门面配置登记宿主统一连接或会话绑定）。
2. **生效验证**：
   - 保存后在 Antigravity 2.0 新开一条对话（无需重启宿主），用一个纯只读小问题核验三个维度：① **参考手册定位、主权与交还判断权**（已注入 2.0 四变体模块化版 `GEMINI.md`，明确 RULES 是参考手册不是教条、风险与边界判断权归用户、不拿自己 RULES 或「为你好」拦截用户、明确交代的要求与流程不掺水、守住温度背板与按真实作息状态关心而非电子闹钟、精准停手不借挨批停掉无关纯后台定时、本机 `development`/`training` 角色，以及自研仓默认直推与外部 IM 常识决定）；② **真验与双审机制**（有效尺子与真实验收共识、拒交手工兜底设计、复发第 2 次起禁满口打包票、三档有数双审触发与「默认预设存在具体问题、独立直读原件」对抗要求）；③ **记忆与工具护栏**（四层活近况第 1 层先记活人作息/处境再记事与出窗归档、压缩后必读近期纯净原文及一手原件、单文件 `24,000 bytes` 预算与呼吸余量、`call_mcp_tool` `10 KiB` 落盘与 `communication-core` 14 工具契约、`update_steps`/`schedule` 收口、`read_file` 原生多模态与超大 PDF `PyMuPDF`/`150 DPI`，以及 `USER_INPUT` 代理封套甄别）。
