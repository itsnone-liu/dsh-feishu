# -*- coding: utf-8 -*-
"""
把"体系 A 接入"推广到芒种的**所有** profile。

## 为什么

用户 2026-12-10 晚："芒种这边就应该不仅是群，而是所有会话都上体系A了"

不只是 feishu（飞书群）那个入口，**headless / web / grok-test**
这些入口跑出来的会话也该有体系 A 的记忆。

## 前提（已核实）

- `a1-recall` 依赖 `ctx.on("agent/pre-step")` + `ctx.inject(["tools"])`。
  两者都**与 profile 无关**：
  - `agent/pre-step` 是核心 agent 钩子，任何用 dsh-agent 的 profile 都触发
  - `tools` 服务在 dsh-base 里
- 所以"能不能挂上去"取决于该 profile 是否有 agent，而不是它是不是 feishu。

## 为什么用 Python 在远端写

这台机器上（和 MINGT 一样）**从 Linux 传过去的文本会损坏**：
中文注释末尾的换行被吃掉 ⇒ YAML 解析失败 ⇒ DSH 直接起不来。
⇒ profile 一律在远端用 Python 生成/改写。

## 用法

    python D:/dsh-install/promote-system-a.py --dry-run   # 只看会改什么
    python D:/dsh-install/promote-system-a.py              # 实际改
"""

import pathlib
import sys
import datetime

DSH = pathlib.Path(r'C:\Users\pc\.dsh')
PROFILES = DSH / 'profiles'

# 要推广到的 profile（feishu 已经接过了）。
TARGETS = ['headless', 'web', 'grok-test']

# 插件所在（芒种的桥 repo —— 依赖要从那里解析）。
PLUGINS = pathlib.Path(r'D:\qjcNetDiskDownload\dsh-feishu\plugins')

# 学习库与 CLI（芒种上部署的位置）。
LEARNING = r'D:\dsh-learning'
RECALL_CLI = LEARNING + r'\cli\recall.mjs'
NOTE_CLI = LEARNING + r'\cli\note.mjs'
REFLECT_CLI = LEARNING + r'\cli\reflect.mjs'
DB = LEARNING + r'\var\learning.db'


def a1_entry():
    return [
        '    # ── 体系 A：分层召回 + 主动召回 + 工作集退出 ──',
        '    #',
        '    # ⚠️ 与 evolve **互斥**：两边都注入 = 双份上下文。',
        '    # 存量 evolve 数据**保留**（不删），但不再自动注入 ⇒ 可随时回滚。',
        '    - id: a1-recall',
        '      name: file:///' + str(PLUGINS).replace('\\', '/') + '/a1-recall.js',
        '      config:',
        '        enabled: true',
        '        cliPath: ' + RECALL_CLI,
        '        dbPath: ' + DB,
        '        learningRoot: ' + LEARNING,
    ]


def note_entry():
    return [
        '    # ── 认知线索（方案 §5-2）──',
        '    - id: cognition-note',
        '      name: file:///' + str(PLUGINS).replace('\\', '/') + '/cognition-note.js',
        '      config:',
        '        enabled: true',
        '        cliPath: ' + NOTE_CLI,
        '        dbPath: ' + DB,
    ]


def opportunity_entry():
    return [
        '    # ── 反思机会（方案 §6.2 / §6.3 的生产侧）──',
        '    - id: reflection-opportunity',
        '      name: file:///' + str(PLUGINS).replace('\\', '/') + '/reflection-opportunity.js',
        '      config:',
        '        enabled: true',
        '        cliPath: ' + REFLECT_CLI,
        '        dbPath: ' + DB,
    ]


def disable_evolve(lines):
    """把**已有**的 evolve 项加上 disabled: true（不新增项）。

    ⚠️ DSH 的 patch 是列表，同 id 后者覆盖前者 —— 新增一项虽然结果一样，
    但文件里留两份会让人以为"有两个 evolve"。
    """
    out = []
    in_evolve = False
    changed = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith('- id: '):
            in_evolve = (stripped == '- id: evolve')
        if in_evolve and stripped == 'disabled: false':
            out.append('  disabled: true')
            changed = True
            continue
        if in_evolve and stripped == 'disabled: true':
            changed = True
        out.append(line)
    return out, changed


def append_to_last_insert(lines, entries):
    """把条目**并进**最后一个 `- insert:` 列表。

    ⚠️ 不能简单拼接：基准末尾是 `- insert:` + 缩进列表，直接再写一个顶层
    `- id:` 会让 YAML 报 "bad indentation of a mapping entry"。
    """
    at = -1
    for i, line in enumerate(lines):
        if line.rstrip() == '- insert:':
            at = i
    if at < 0:
        # 没有 insert 块 ⇒ 新开一个。
        return lines + ['', '- insert:'] + entries
    # 该 insert 块的条目是从 at+1 开始、直到下一个顶层项。
    end = len(lines)
    for i in range(at + 1, len(lines)):
        line = lines[i]
        if line and not line[0].isspace() and not line.startswith('#'):
            end = i
            break
    return lines[:end] + entries + lines[end:]


def process(name, backup_dir, dry_run=False):
    prof = PROFILES / name
    patch = prof / 'cordis.patch.yml'
    if not patch.exists():
        print('  [%s] 没有 cordis.patch.yml，跳过' % name)
        return False
    text = patch.read_text(encoding='utf-8', errors='replace')
    lines = text.split('\n')

    already = []
    for line in lines:
        s = line.strip()
        if s.startswith('- id: '):
            already.append(s[len('- id: '):])

    print('  [%s] 现有 id: %s' % (name, already))
    if 'a1-recall' in already:
        print('    已挂 a1-recall，跳过')
        return False

    new_lines, evo_changed = disable_evolve(lines)
    additions = a1_entry() + [''] + note_entry() + [''] + opportunity_entry()
    new_lines = append_to_last_insert(new_lines, additions)
    out_text = '\n'.join(new_lines)

    if not dry_run:
        b = backup_dir / (name + '.cordis.patch.yml')
        b.write_text(text, encoding='utf-8')
        patch.write_text(out_text, encoding='utf-8')
    print('    evolve 禁用: %s；新增 %d 行' % (evo_changed, len(out_text.split('\n')) - len(lines)))
    return True


def main():
    dry = '--dry-run' in sys.argv
    ts = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    backup = pathlib.Path(r'D:\dsh-install\backup') / ('pre-promote-systema-' + ts)
    if not dry:
        backup.mkdir(parents=True, exist_ok=True)
        print('备份 ->', backup)
    print('推广到 profile:', TARGETS, '（dry-run）' if dry else '')
    for name in TARGETS:
        process(name, backup, dry_run=dry)
    print('完成')


if __name__ == '__main__':
    main()
