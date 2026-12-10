# -*- coding: utf-8 -*-
"""芒种：独立 headless profile 验证注入（不加载 feishu 插件 ⇒ 不需要飞书凭据）。"""
import subprocess, os, pathlib, json

prof = pathlib.Path(r'C:\Users\pc\.dsh\profiles\verify-sa')
prof.mkdir(parents=True, exist_ok=True)
(prof / 'cordis.yml').write_text('[]\n', encoding='utf-8')
(prof / 'package.json').write_text(json.dumps({
    'name': 'dsh-profile-headless', 'private': True, 'dependencies': {},
    'dsh': {'profile': {'bundles': ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']}},
}, indent=2), encoding='utf-8')
# 复制 feishu profile 的 patch（里面有 a1-recall 等）但去掉 feishu 桥插件
base = pathlib.Path(r'C:\Users\pc\.dsh\profiles\feishu\cordis.patch.yml').read_text(encoding='utf-8', errors='replace')
lines = [l for l in base.split('\n') if 'src/index.js' not in l and 'feishu-bridge' not in l]
(prof / 'cordis.patch.yml').write_text('\n'.join(lines), encoding='utf-8')

env = dict(os.environ)
env['PATH'] = r'D:\qjcNetDiskDownload\nodejs;' + env.get('PATH', '')
env['DSH_HOME'] = r'C:\Users\pc\.dsh'
env['DSH_LEARNING_DB'] = r'D:\dsh-learning\var\learning.db'
r = subprocess.run(
    [r'D:\qjcNetDiskDownload\nodejs\node.exe', r'D:\dsh-021\node_modules\@deepseek-ai\dsh\lib\bin.js',
     '--profile', 'verify-sa', 'headless',
     'Tell me what you know about the API port used by project 103.'],
    capture_output=True, env=env, timeout=600)
text = ((r.stdout or b'') + (r.stderr or b'')).decode('utf-8', 'replace')
pathlib.Path(r'D:\dsh-install\verify-mz2.txt').write_text(text, encoding='utf-8')
for l in text.split('\n'):
    if any(k in l for k in ['a1-recall', 'inject', 'rows=', 'reasoning']):
        print(l[:150])
