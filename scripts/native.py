import json,time,sys,uuid,os,subprocess,shutil
from pathlib import Path
R=Path('/Volumes/SSD/qa-halv-2090'); D=Path(__file__).resolve().parents[1]; case=sys.argv[1]; assert case in ('2288','2288m'); out=R/('session'+case);out.mkdir(exist_ok=True,mode=0o700);cmd=sys.argv[2];args=sys.argv[3:];app=R/('Halv-'+case+'.app')/'Contents/MacOS/halv';pidfile=out/'pid';home=Path('/tmp')/('hq'+case+'n')
if cmd=='restart':
 assert app.is_file() and home.is_dir() and not pidfile.exists();cli=home/'.smoke/bin/claude'
if cmd=='start':
 assert app.is_file() and not pidfile.exists();home.mkdir(mode=0o700,exist_ok=False)
 for folder in ['Library/Application Support','.smoke/bin','tmp','QA-A','QA-B','orca']:(home/folder).mkdir(parents=True)
 for proj in ['QA-A','QA-B']:
  path=home/proj;subprocess.run(['git','init','-q','-b','main',str(path)],check=True);(path/'demo.txt').write_text(proj+' disposable sample');subprocess.run(['git','-C',str(path),'add','demo.txt'],check=True);subprocess.run(['git','-C',str(path),'-c','user.name=QA Fixture','-c','user.email=qa@invalid.example','-c','core.hooksPath=/dev/null','commit','-qm','Prepare disposable QA sample'],check=True)
 cli=home/'.smoke/bin/claude';shutil.copy2(D/'scripts/fake-claude-stream.py',home/'.smoke/bin/claude-stream');(home/'.smoke/bin/claude-stream').chmod(0o700)
 for n in ['claude','gemini','agy','codex']:shutil.copy2(D/'scripts/fakecli.sh',home/'.smoke/bin'/n);(home/'.smoke/bin'/n).chmod(0o700)
 (home/'.claude.json').write_text(json.dumps({'oauthAccount':{'emailAddress':'smoke@halv-smoke.invalid','organizationUuid':'00000000-0000-4000-8000-000000000000','organizationName':'Halv smoke fixture'}}))
 for f in ['.zshenv','.zprofile','.zshrc','.profile','.bash_profile']:(home/f).write_text('export PATH="$HOME/.smoke/bin:/usr/bin:/bin:/usr/sbin:/sbin"\n')
if cmd in('start','restart'):
 env=dict(HOME=str(home),CFFIXED_USER_HOME=str(home),PATH=str(cli.parent)+':/usr/bin:/bin:/usr/sbin:/sbin',HALV_QA_DIR=str(out),HALV_ORCA_DATA_DIR=str(home/'orca'),TMPDIR=str(home/'tmp')+'/',LANG='en_US.UTF-8',SHELL='/bin/zsh');p=subprocess.Popen([str(app)],cwd=home,env=env,start_new_session=True,stdin=subprocess.DEVNULL,stdout=open(out/'app.log','ab'),stderr=subprocess.STDOUT);pidfile.write_text(str(p.pid));print(p.pid);sys.exit()
name=uuid.uuid4().hex if cmd!='shot' else args[0]; assert name.replace('-','').isalnum();job={'id':name}
if cmd=='shot':job['snapshot']=True
elif cmd=='key':job.update(key=args[0],repeat=int(args[1]))
elif cmd=='js':job['js']=args[0]
elif cmd=='file':job['js']=Path(args[0]).read_text()
else:raise ValueError(cmd)
req=out/'request.json'
for _ in range(100):
 if not req.exists():break
 time.sleep(.1)
assert not req.exists();temp=out/'request.tmp';temp.write_text(json.dumps(job));temp.rename(req);result=out/(name+'.json');
for _ in range(350):
 if result.exists():break
 time.sleep(.1)
else:raise TimeoutError(name)
print(result.read_text());sys.exit(bool(json.loads(result.read_text())['error']))
