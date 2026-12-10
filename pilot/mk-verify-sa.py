# -*- coding: utf-8 -*-
"""芒种：生成独立的 verify-sa profile（只用 Python 写文件，避免换行被吃）。"""
import pathlib, json

prof = pathlib.Path(r'C:\Users\pc\.dsh\profiles\verify-sa')
prof.mkdir(parents=True, exist_ok=True)

(prof / 'cordis.yml').write_text(
    "# dsh profile root\n[]\n", encoding='utf-8')
(prof / 'package.json').write_text(json.dumps({
    'name': 'dsh-profile-headless', 'private': True, 'dependencies': {},
    'dsh': {'profile': {'bundles': ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']}},
}, indent=2), encoding='utf-8')

patch = """- insert:
    - id: a1-recall
      name: file:///D:/qjcNetDiskDownload/dsh-feishu/plugins/a1-recall.js
      config:
        enabled: true
        cliPath: D:\\dsh-learning\\cli\\recall.mjs
        learningRoot: D:\\dsh-learning
        dbPath: D:\\dsh-learning\\var\\learning.db
        worksetExit: true
        usePlan: false
"""
(prof / 'cordis.patch.yml').write_text(patch, encoding='utf-8')
print('verify-sa profile written, patch lines =', patch.count('\n'))
