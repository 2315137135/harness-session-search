"""Exercise the built sess TUI in an isolated tmux server and fixture index."""
import json
import os
import pathlib
import shlex
import shutil
import signal
import subprocess
import time
import unicodedata
import re

project = pathlib.Path(__file__).resolve().parents[1]
root = project / 'eval/results' / ('tui-implementation-' + time.strftime('%Y%m%d-%H%M%S'))
root.mkdir(parents=True)
socket = f'sess-impl-{os.getpid()}'
cwd = root / '工作目录 with spaces'
cwd.mkdir()
bindir = root / 'bin'
bindir.mkdir()
(root / 'config.json').write_text(json.dumps({'embedding': {'enabled': False}}))
(root / 'socket.txt').write_text(socket)
(root / 'trace.jsonl').write_text('')
(root / 'child.mjs').write_text('''import { appendFileSync } from 'node:fs';
import readline from 'node:readline';
appendFileSync(process.env.SESS_UI_CHILD_LOG, JSON.stringify({pid:process.pid,cwd:process.cwd(),args:process.argv.slice(2),raw:!!process.stdin.isRaw,bindings:['SESS_SESSION_ID','CODEX_THREAD_ID','PI_SESSION_ID','PI_SESSION_FILE'].filter(k=>process.env[k])})+'\\n');
const rl=readline.createInterface({input:process.stdin,output:process.stdout});
rl.on('line',line=>{if(line==='exit')rl.close();});
rl.on('SIGINT',()=>rl.close());
console.log('SESS_RESUMED_READY');
''')
(bindir / 'node').symlink_to(shutil.which('node'))
(bindir / 'pi').write_text('#!/bin/sh\nexec ' + shlex.join([shutil.which('node'), str(root / 'child.mjs')]) + ' "$@"\n')
(bindir / 'pi').chmod(0o755)
seed = r'''
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {SessionService} from './dist/src/service.js';
import {config} from './dist/src/config.js';
import {segmentTranscript} from './dist/src/segments.js';
const dir=process.env.SESS_UI_ROOT, cwd=process.env.SESS_UI_CWD;
const service=new SessionService(config({dataDir:dir}));
for(let i=0;i<36;i++) {
 const file=join(dir,`fixture-${i}.jsonl`);
 writeFileSync(file,'fixture');
 const messages=Array.from({length:i===1?120:50},(_,j)=>({nativeId:`m${j+1}`,seq:j+1,role:j%2?'assistant':'user',text:j===2||j===3?'':`${j===0?'needle ':''}第 ${j+1} 条消息\n\n`+('中文预览 👩🏽‍💻 é，路径包含 空格。\n\n').repeat(i===2 && j===0?5000:i===1?1:i===0?2:30)+`\nEND-MESSAGE-${j+1}`,ts:j+1,tools:j===2||j===3?['bash']:[],active:true,injected:false,final:j%2===1,branch:'main',locator:`m${j+1}`}));
 const tr={info:{source:'pi',nativeId:`fixture-${i}`,title:`${String(i+1).padStart(2,'0')} · 会话检索与界面设计 👩🏽‍💻`,cwd:i===35?'/other':cwd,createdAt:1,updatedAt:Date.now()-i*86400000,locator:file,stamp:'1',native:{path:file}},messages,capabilities:{branches:true,toolCalls:false,toolResults:false}};
 service.store.put(tr,segmentTranscript(tr),'');
}
await service.close();
'''
subprocess.run(['node', '--disable-warning=ExperimentalWarning', '--input-type=module'], input=seed,
               text=True, cwd=project, env={**os.environ, 'SESS_UI_ROOT': str(root), 'SESS_UI_CWD': str(cwd)}, check=True)
launch = root / 'launch.sh'
launch.write_text('\n'.join([
    'stty -g > ' + shlex.quote(str(root / 'before.stty')),
    shlex.join(['env', '-u', 'DISPLAY', '-u', 'WAYLAND_DISPLAY', '-u', 'NO_COLOR', 'PATH=' + str(bindir) + ':/usr/bin:/bin', 'SESS_CLIPBOARD_OSC52=1',
                'SESS_UI_CHILD_LOG=' + str(root / 'child.jsonl'), 'SESS_TUI_TRACE=' + str(root / 'trace.jsonl'),
                'SESS_SESSION_ID=pi:wrong-parent', 'CODEX_THREAD_ID=wrong-parent', 'PI_SESSION_ID=wrong-parent', 'PI_SESSION_FILE=/wrong-parent',
                str(project / 'bin/sess'), '--data-dir', str(root)]),
    'probe_status=$?',
    'stty -g > ' + shlex.quote(str(root / 'after.stty')),
    'printf "SESS_RETURNED status=%s\\n" "$probe_status"',
    'exec bash --noprofile --norc', '',
]))
checks = []


def tm(*args):
    return subprocess.run(['tmux', '-L', socket, *args], capture_output=True, text=True, check=True).stdout


def resize(cols, lines):
    trace=root/'trace.jsonl'
    before=len(trace.read_text().splitlines()) if trace.exists() else 0
    tm('resize-window','-t','sess','-x',str(cols),'-y',str(lines))
    wait(lambda: any(json.loads(line).get('event')=='resize' and json.loads(line).get('columns')==cols for line in trace.read_text().splitlines()[before:]), 'resize applied')
    time.sleep(.15)


def screen():
    return tm('capture-pane', '-p', '-t', 'sess')


def events(name):
    return [event for line in (root/'trace.jsonl').read_text().splitlines() if (event := json.loads(line)).get('event') == name]


def in_search():
    return '返回 [Esc]' in screen() or screen().startswith('[Esc]')


def in_list():
    return not in_search() and not in_preview()


def in_preview():
    return '正文 预览 [Esc]' in screen()


def recent(count):
    return f'{count} 条最近会话' in screen() or bool(re.search(fr'\b{count} 条 · \d+ ms', screen().splitlines()[-1]))


def wait(predicate, title, timeout=12):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = predicate()
        if value:
            return value
        time.sleep(.04)
    raise AssertionError(title + '\n' + screen())


def send(*keys):
    for key in keys:
        tm('send-keys', '-t', 'sess', key)
        time.sleep(.06)


def click_text(label):
    lines = screen().splitlines()
    y, line = next((y, line) for y, line in enumerate(lines) if label in line)
    prefix = line[:line.index(label)]
    x = sum(2 if unicodedata.east_asian_width(char) in ('W', 'F') else 1 for char in prefix) + 2
    tm('send-keys', '-t', 'sess', '-l', f'\x1b[<0;{x};{y+1}M\x1b[<0;{x};{y+1}m')
    time.sleep(.1)


def wheel(x, y, down=True, count=1):
    previous=len(events('wheel'))
    sequence=f'\x1b[<{65 if down else 64};{x};{y}M'
    for _ in range(count):
        tm('send-keys', '-t', 'sess', '-l', sequence)
        time.sleep(.02)
    wait(lambda:len(events('wheel')) >= previous+count, 'wheel delivery')
    time.sleep(.08)
    return events('wheel')[-1]


def snapshot(name):
    time.sleep(.08)
    text = screen()
    (root / (name + '.txt')).write_text(text)
    (root / (name + '.ansi')).write_text(tm('capture-pane', '-e', '-p', '-t', 'sess'))
    return text


def record(name):
    checks.append({'check': name, 'passed': True})
    (root / 'checks.json').write_text(json.dumps(checks, ensure_ascii=False, indent=2))
    print('PASS', name, flush=True)


started = False
try:
    tm('new-session', '-d', '-x', '132', '-y', '38', '-s', 'sess', '-c', str(cwd), 'bash ' + shlex.quote(str(launch)))
    started=True
    wait(lambda: recent(36) and '#50' in screen(), 'initial all-directory summary')
    text=snapshot('00-initial')
    ansi=(root/'00-initial.ansi').read_text()
    assert '目录 [d]' in text and '来源 [s]' in text and '[全部目录]' in text
    assert '当前目录 ' in text and '[all]' in text
    assert '操作线索' not in text and '点击即生效' not in text and 'F6' not in text
    assert '#1 ' in text and '#49 ' in text and '#50 ' in text and '#2 ' not in text
    assert '预览 正文 [Enter] 翻页 [←→]' in text
    assert '信息 [m] 恢复 [r] 复制恢复命令 [c]' in text
    assert '▸' not in text
    assert re.search(r'36 条最近会话.*ms\s*$',text.splitlines()[-1])
    assert '\x1b[7m' not in ansi
    assert '38;5;110' in ansi and '38;5;250' in ansi and '38;5;65' in ansi
    body_top=next(line for line in text.splitlines() if '预览 正文 [Enter]' in line)
    assert body_top.count('┬')==1 and '╮ ╭' not in body_top
    body_row=next(line for line in text.splitlines() if '#1 ' in line)
    assert body_row.count('│')==3, 'body panes must share a single divider'
    assert re.search(r'38;5;110m[^\x1b]*你',ansi)
    assert re.search(r'38;5;110m[^\x1b]*助手',ansi)
    assert re.search(r'38;5;110m全部目录',ansi)
    assert not re.search(r'38;5;65m[^\x1b]*当前目录',ansi)
    record('white shared border, blue roles and selected filters, green values and red shortcuts')
    click_text('正文 [Enter]')
    wait(lambda:in_preview() and '#2 ' in screen(),'full conversation for wheel checks')
    send('Down')
    wait(lambda:events('page')[-1]['top']==1,'Down scrolls one line in full conversation')
    assert '1/36' in screen() and in_preview()
    send('Up')
    wait(lambda:events('page')[-1]['top']==0,'Up scrolls one line back')
    assert '1/36' in screen() and in_preview()
    record('full conversation uses Up/Down for line scrolling without switching sessions')
    send('End')
    wait(lambda:'最近提问 #1 ' not in screen(),'End updates pinned context')
    end_prompt=int(re.search(r'最近提问 #(\d+)',screen()).group(1))
    wheel(100,9,False,20)
    wait(lambda:int(re.search(r'最近提问 #(\d+)',screen()).group(1))<end_prompt,'mouse scrolling updates pinned context')
    send('Home')
    wait(lambda:'最近提问 #1 ' in screen(),'Home restores the first prompt')
    content_y=9
    left_state=wheel(15,content_y,True,4)
    assert left_state['left']>0 and left_state['right']==0
    right_state=wheel(100,content_y,False,4)
    assert right_state['pane']=='timeline' and right_state['left']==left_state['left'] and right_state['right']==0
    right_state=wheel(100,content_y,True,4)
    assert right_state['right']>0 and right_state['left']==left_state['left']
    wheel(100,content_y,False,100)
    wheel(15,content_y,False,100)
    outside=wheel(2,1,True,3)
    assert outside['left']==0 and outside['right']==0
    send('Escape','Right')
    assert not in_preview(), 'paging must never activate a hidden body focus'
    send('Left','Tab','S-Tab','F6')
    assert '会话元信息' not in screen() and not in_preview()
    record('independent mouse scrolling and no hidden preview focus or F6 action')
    click_text('正文 [Enter]')
    wait(lambda:in_preview() and '#2 ' in screen(), 'click opens full conversation in place')
    assert '工具 ×2' in screen()
    assert '#49  你' not in screen()
    full=screen()
    send('Enter')
    assert screen()==full, 'Enter in full conversation must not open another mode'
    wait(lambda:'最近提问 #1 ' in screen(),'pinned prompt starts at current reading location')
    send('End')
    wait(lambda:bool(re.search(r'最近提问 #(\d+)',screen())) and int(re.search(r'最近提问 #(\d+)',screen()).group(1))>1,'pinned prompt follows scrolling')
    prompt_seq=int(re.search(r'最近提问 #(\d+)',screen()).group(1))
    assert prompt_seq<49, 'must not pin the last user message of the session'
    click_text('最近提问')
    wait(lambda:events('jump') and events('jump')[-1]['seq']==prompt_seq and f'#{prompt_seq}  你' in screen(),'click jumps to the prompt for the current reading location')
    assert in_preview() and '1/36' in screen() and events('reading')[-1]['first']==prompt_seq
    send('Down')
    assert f'最近提问 #{prompt_seq}' in screen()
    snapshot('01-current-prompt')
    click_text('预览 [Esc]')
    wait(lambda:not in_preview() and '#49 ' in screen(),'click returns to summary')
    assert '最近提问' not in screen()
    record('pinned prompt follows the reading location and clicks jump to the corresponding question')
    record('one-step summary/full toggle, raw dialogue and folded tools')
    click_text('信息 [m]')
    wait(lambda:'会话元信息' in screen(), 'click metadata')
    assert 'Harness 数据' not in screen()
    snapshot('01-meta')
    send('End')
    assert '恢复命令' in screen() and 'Harness 数据' not in screen()
    send('Escape')
    wait(lambda:'会话元信息' not in screen(), 'close metadata')
    send('m')
    wait(lambda:'会话元信息' in screen(),'m metadata')
    click_text('关闭 [Esc]')
    wait(lambda:'会话元信息' not in screen(),'click metadata close')
    assert '#49 ' in screen()
    record('metadata is an independent closable modal that preserves summary position')
    send('/')
    tm('send-keys','-t','sess','-l','/dsormc')
    wait(lambda:'› /dsormc' in screen(),'all letter shortcuts are literal during search')
    send('End','C-u')
    tm('send-keys','-t','sess','-l','needle')
    wait(lambda:'关键词结果' in screen(),'keyword search')
    click_text('返回 [Esc]')
    assert not in_search() and 'needle' in screen()
    send('/','End','C-u','Enter')
    wait(lambda:recent(36) and not in_search(),'clear query')
    record('search editing, literal shortcut keys and clickable search exit')
    click_text('当前目录')
    wait(lambda:recent(35),'click current directory')
    send('d')
    wait(lambda:recent(36),'d widens back to all')
    click_text('codex')
    wait(lambda:recent(0),'click source')
    click_text('all')
    wait(lambda:recent(36),'click source reset')
    click_text('目录 [d]')
    wait(lambda:recent(35),'click directory heading')
    click_text('全部目录')
    wait(lambda:recent(36),'click all directories')
    send('o')
    assert '操作线索' not in screen() and recent(36)
    record('filter headings and choices are clickable and operation clues stay off')
    send('Down','Down','Enter')
    wait(lambda:in_preview() and events('reading')[-1]['more'],'long full dialogue')
    for _ in range(6):
        before=len(events('reading'))
        send('End','Right')
        wait(lambda:len(events('reading'))>before,'long message continuation')
        if events('reading')[-1]['last']>1: break
    assert events('reading')[-1]['last']>1
    send('Home')
    wait(lambda:'第 1 条消息' in screen(),'Home returns to start of long message')
    assert 'omitted' not in screen()
    snapshot('02-full-long')
    send('Escape','Up','Enter')
    wait(lambda:in_preview() and events('reading')[-1]['last']==25,'120-message full conversation')
    send('End','Down')
    wait(lambda:events('reading')[-1]['last']>25,'Down loads the next full conversation page at its edge')
    assert '2/36' in screen() and in_preview()
    for _ in range(8):
        if events('reading')[-1]['last']==120: break
        send('End','Right')
    assert events('reading')[-1]['last']==120
    assert events('reading')[-1]['first']>1
    send('Home','Left')
    wait(lambda:events('reading')[-1]['first']==1,'backward full conversation paging')
    send('End','Right')
    wait(lambda:events('reading')[-1]['last']>=100,'forward after cache trim')
    send('Escape','Up')
    wait(lambda:'1/36' in screen() and '#49 ' in screen(),'return to first summary')
    record('raw messages continue beyond 40000 chars and cached dialogue pages load in both directions')
    click_text('复制恢复命令 [c]')
    wait(lambda:'已发送终端剪贴板请求' in screen(),'click copy command')
    assert re.search(r'36 条最近会话.*ms\s*$',screen().splitlines()[-1])
    click_text('刷新 [F5]')
    wait(lambda:recent(36) and '#50 ' in screen(),'click refresh')
    record('copy and refresh shortcuts are clickable and keep right-side statistics')
    send('C-p')
    wait(lambda:'帮助与操作' in screen(),'help menu')
    click_text('查看元信息与源文件')
    wait(lambda:'会话元信息' in screen(),'help menu mouse action')
    send('Escape')
    for cols, lines in [(80,24),(45,16),(30,16),(24,8),(160,45),(132,38)]:
        resize(cols,lines)
        text=snapshot(f'03-resize-{cols}')
        assert 'Error' not in text and 'SESS_RETURNED' not in text
        if cols==80: assert next(line for line in text.splitlines() if '01 ·' in line).rstrip().endswith('│')
        send('d')
        wait(lambda:recent(35),'directory shortcut after resize')
        send('d')
        wait(lambda:recent(36),'directory reset after resize')
    record('responsive split filters and compact layout through 24x8')
    resize(80,24)
    send('Enter')
    wait(lambda:in_preview() and '#1 ' in screen(),'narrow full dialogue')
    send('/','Escape')
    assert in_preview()
    send('Escape')
    assert '01 ·' in screen() and not in_preview()
    resize(132,38)
    record('narrow full conversation returns directly to list and search preserves page')
    click_text('恢复 [r]')
    wait(lambda: 'SESS_RESUMED_READY' in screen(), 'native child handoff')
    child=json.loads((root/'child.jsonl').read_text().splitlines()[-1])
    assert child['cwd']==str(cwd) and not child['raw'] and not child['bindings']
    assert child['args'][0]=='--session'
    tm('send-keys','-t','sess','-l','exit')
    send('Enter')
    wait(lambda:'已返回 sess' in screen(),'return from resumed child')
    snapshot('11-return')
    record('resume argv/cwd/identity isolation and return')
    send('r')
    wait(lambda:'SESS_RESUMED_READY' in screen(),'second handoff')
    send('C-c')
    wait(lambda:'已返回 sess' in screen() or '会话已退出 (SIGINT)' in screen(),'child interrupt return')
    record('child Ctrl+C preserves sess')
    (bindir/'pi').unlink()
    send('r')
    wait(lambda:'启动失败' in screen(),'spawn failure recovery')
    snapshot('12-spawn-failed')
    record('missing native CLI returns to TUI')
    send('F5')
    wait(lambda:recent(36),'refresh')
    record('worker restart and refresh')
    click_text('退出 [Ctrl+C]')
    wait(lambda:'SESS_RETURNED status=0' in screen(),'clean exit')
    assert (root/'before.stty').read_text()==(root/'after.stty').read_text()
    assert '中文预览' not in snapshot('13-exited')
    record('terminal mode restored and preview not dumped to shell')
    (root/'after.stty').rename(root/'normal-exit.stty')
    (bindir/'pi').write_text('#!/bin/sh\nexec '+shlex.join([shutil.which('node'),str(root/'child.mjs')])+' "$@"\n')
    (bindir/'pi').chmod(0o755)
    before=len((root/'trace.jsonl').read_text().splitlines())
    tm('send-keys','-t','sess','-l',shlex.join(['bash',str(launch)]))
    send('Enter')
    wait(lambda:any(json.loads(line).get('event')=='started' for line in (root/'trace.jsonl').read_text().splitlines()[before:]),'restart for signal check')
    wait(lambda:recent(36),'recents after restart')
    send('r')
    wait(lambda:'SESS_RESUMED_READY' in screen(),'child for SIGTERM')
    pid=next(json.loads(line)['pid'] for line in reversed((root/'trace.jsonl').read_text().splitlines()) if json.loads(line).get('event')=='started')
    os.kill(pid,signal.SIGTERM)
    wait(lambda:(root/'after.stty').exists(),'SIGTERM cleanup')
    assert(root/'before.stty').read_text()==(root/'after.stty').read_text()
    record('SIGTERM during native child closes child and restores terminal')
except Exception:
    snapshot('failure')
    raise
finally:
    if started:
        subprocess.run(['tmux','-L',socket,'kill-server'],capture_output=True)
    print('Artifacts:',root,flush=True)
