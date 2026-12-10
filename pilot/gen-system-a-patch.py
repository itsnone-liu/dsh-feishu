# -*- coding: utf-8 -*-
"""
在 MINGT 上生成"体系 A 接入"的 profile patch。

## 为什么必须在远端生成（实测）

⚠️ **这台机器上 scp 传输会损坏某些字节** —— profile patch 里的中文注释
末尾换行被吃掉 ⇒ YAML 报 "bad indentation of a mapping entry" ⇒
**DSH 直接起不来**（loadProfileDirectory 对 profile 自己的 patch 不做降级）。

⇒ 补丁**在远端生成**，不经传输。

## 用法

    python D:\dsh\ws\gen-system-a-patch.py
    python D:\dsh\ws\gen-system-a-patch.py --apply   # 直接写进 CI profile

"""
import pathlib
root = pathlib.Path(r'D:\dsh')
base = (root / 'home' / 'profiles' / 'ci' / 'cordis.patch.yml').read_text(encoding='utf-8')
lines = base.split('\n')
out = []
i = 0
seen_evolve_override = False
while i < len(lines):
    line = lines[i]
    # 基准里原本就有 evolve 的 override（- id: evolve + name + config）
    # ⇒ 只需要把 disabled 加进去，不再额外追加一条。
    if line.strip() == '- id: evolve' and not seen_evolve_override:
        seen_evolve_override = True
        out.append(line)
        out.append(lines[i + 1])
        out.append('  disabled: true')
        i += 3
        continue
    out.append(line)
    i += 1
text = '\n'.join(out)
# 追加 a1-recall（体系 A 的召回注入 + 四个工具 + 工作集退出）
a1 = '''

# ── 体系 A：分层召回 + 主动召回 + 工作集退出（2026-12-10）──
#
# ⚠️ 与 evolve **互斥**：evolve 的注入是"一次性快照、从不回收"，
#   和体系 A 的分层召回同时注入 = 模型看到两份记忆（双份上下文）。
#   evolve 的**数据保留**（evolve_memory.json 不动）⇒ 回滚只需去掉下面几行。
- insert:
    - id: a1-recall
      name: D:\\dsh\\dsh-feishu\\plugins\\a1-recall.js
      config:
        enabled: true
        cliPath: D:\\dsh\\dsh-learning\\cli\\recall.mjs
        dbPath: D:\\dsh\\learning\\learning.db
        learningRoot: D:\\dsh\\dsh-learning
        memoryCliPath: D:\\dsh\\dsh-learning\\cli\\memory.mjs
        noteCliPath: D:\\dsh\\dsh-learning\\cli\\note.mjs
        opportunityCliPath: D:\\dsh\\dsh-learning\\cli\\reflect.mjs
        # 2026-12-10：初始召回默认不做模型层规划（方案 §3.4）。
        usePlan: false
        memoryTools: true
        noteTools: true
        opportunityTools: true
        # 工作集退出：旧记忆随任务变化退出上下文（真实 session 验证过）。
        worksetExit: true
        worksetMaxReplacements: 20
'''
target = root / 'ws' / 'mang-system-a.yml'
target.write_text(text + a1, encoding='utf-8')
print('wrote', target, 'lines=', (text + a1).count('\n') + 1)
print('a1-recall:', (text + a1).count('id: a1-recall'), ' evolve:', (text + a1).count('id: evolve'))
