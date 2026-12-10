# -*- coding: utf-8 -*-
"""
把体系 A 接入推广到芒种的所有 profile。

用户 2026-12-10 晚：芒种这边就应该不仅是群，而是所有会话都上体系A了。
"""
import pathlib, shutil, datetime, sys

DSH_HOME = pathlib.Path(r'D:\dsh\home')
PROFILES = DSH_HOME / 'profiles'
PLUGINS = 'file:///D:/dsh/dsh-feishu/plugins'
CLI = r'D:\dsh\dsh-learning\cli'
DB = r'D:\dsh\learning\learning.db'
TARGETS = ['feishu', 'headless']

# 体系 A 的挂载条目（**不含** '- insert:'，那是列表头）。
A1_ENTRIES = [
    '    - id: a1-recall',
    '      name: ' + PLUGINS + '/a1-recall.js',
    '      config:',
    '        enabled: true',
    '        cliPath: ' + CLI + r'\recall.mjs',
    '        dbPath: ' + DB,
    '        # machine left empty => CLI auto-detects this host machineId()',
    '        noteCliPath: ' + CLI + r'\note.mjs',
    '        opportunityCliPath: ' + CLI + r'\reflect.mjs',
]


def load_base():
    """取 feishu profile 的 patch 作为基准（它已经有体系 A 的完整配置）。"""
    return (PROFILES / 'feishu' / 'cordis.patch.yml').read_text(encoding='utf-8')



def disable_existing_evolve(text):
    """把 profile 里已有的 `- id: evolve` 项加上 disabled: true。

    ⚠️ **不新增项**（新增会变成同 id 两项 —— DSH 的 patch 是列表，
    同 id 后者覆盖前者，结果虽一样但文件里留两份会误导）。

    ⚠️ evolve 与体系 A **互斥**：evolve 的注入是"一次性快照、从不回收"，
    和体系 A 的分层召回同时注入 = 模型看到两份记忆。
    数据保留（不删）⇒ 回滚只需把 disabled 改回 false。
    """
    lines = text.split('\n')
    out = []
    hit = False
    for l in lines:
        out.append(l)
        if l.strip() == '- id: evolve':
            hit = True
        elif hit and l.strip().startswith('name:'):
            out.append('  disabled: true')
            hit = False
    if not hit:
        # 没有 evolve 项 ⇒ 不用管（这个 profile 本来就没挂）
        pass
    return '\n'.join(out)


def process(name, backup, dry_run=False):
    prof = PROFILES / name
    patch_file = prof / 'cordis.patch.yml'
    if not patch_file.exists():
        print('  跳过', name, '（没有 patch）')
        return
    text = patch_file.read_text(encoding='utf-8')
    if 'a1-recall' in text:
        print('  跳过', name, '（已有 a1-recall）')
        return
    # 备份
    shutil.copy2(patch_file, backup / (name + '-cordis.patch.yml'))
    if dry_run:
        print('  [dry] 会加 a1-recall + 三个工具到', name)
        return
    lines = text.split('\n')
    out = []
    inserted = False
    # ⚠️ 空 patch（`[]`）必须**先去掉** —— 一个 YAML 文档不能同时是
    # 空数组和数组项列表（"[]" 与 "- insert:" 并列 ⇒ 解析失败）。
    empty_idx = next((i for i, l in enumerate(lines) if l.strip() == '[]'), None)
    if empty_idx is not None:
        lines = lines[:empty_idx] + lines[empty_idx + 1:]
    for i, l in enumerate(lines):
        out.append(l)
        if not inserted and l.strip() == '- insert:':
            # 在这个 insert 列表的**开头**插我们自己的条目
            out.append('    # --- system A (2026-12-10): every session gets memory ---')
            out.append('    #')
            out.append('    # Mutually exclusive with evolve: both injecting = double context.')
            out.append('    # evolve data is kept -> rollback = delete these lines.')
            for entry in A1_ENTRIES:
                # ⚠️ append 不是 extend：entry 是**字符串**，
                # extend 会把字符串按字符迭代（实测产出逐字符拆散的 YAML）。
                out.append(entry)
            out.append('')
            inserted = True
    if not inserted:
        out.append('')
        out.append('- insert:')
        for entry in A1_ENTRIES:
            out.append(entry)
    patch_file.write_text('\n'.join(out), encoding='utf-8')
    print('  已加到', name, '（', len(out), '行 ）')


def main():
    dry = '--dry-run' in sys.argv
    ts = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    backup = pathlib.Path(r'D:\dsh\backup') / ('pre-systema-all-' + ts)
    backup.mkdir(parents=True, exist_ok=True)
    print('备份 ->', backup)
    for name in TARGETS:
        process(name, backup, dry_run=dry)
    print('完成')


if __name__ == '__main__':
    main()
