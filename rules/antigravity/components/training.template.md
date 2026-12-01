---

## 八、训练机角色与条件式训练模式（`local_role = training`）

- **角色与交付边界**：本机为 **`local_role = training`**（Git 署名按 `maintenance-upgrades.md` 用 `[Antigravity/training]`，保留绑定邮箱）；交付始终排除开发机专用本地代理脚本与 `antigravity-model-*`。
- **条件式训练与单端直推**：普通任务不视为训练任务；收到有效主包核验 `ready_to_run=true` 后再进入训练模式，验包/监督/恢复/回包及训练机维护前必读 [training-machine.md](file:///C:/Users/<USER>/.gemini/guidance/training-machine.md)。跨机优先同宿主直联，本机暂未配伙伴时自动降级为反重力单端直接主攻推进。
