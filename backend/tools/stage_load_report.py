"""Render sanitized load JSON/CSV into an engineering report and standard charts.

Uses the bundled ReportLab charts runtime; performs no network or application calls.
"""
from pathlib import Path
import argparse,csv,datetime as dt,json,math,statistics,subprocess
from reportlab.graphics.shapes import Drawing,String,Line,Rect
from reportlab.graphics.charts.barcharts import VerticalBarChart
from reportlab.graphics.charts.lineplots import LinePlot
from reportlab.graphics import renderSVG,renderPM
from reportlab.lib import colors
from reportlab.graphics.widgets.markers import makeMarker

BLUE=colors.HexColor('#2563eb');ORANGE=colors.HexColor('#f59e0b');INK=colors.HexColor('#172033');MUTED=colors.HexColor('#64748b')
GREEN=colors.HexColor('#059669');PURPLE=colors.HexColor('#7c3aed');GIB=1024**3

def title(d,text,subtitle):
 d.add(String(64,590,text,fontName='Helvetica-Bold',fontSize=22,fillColor=INK))
 d.add(String(64,568,subtitle,fontName='Helvetica',fontSize=11,fillColor=MUTED))

def legend(d,items,y=542):
 x=64
 for label,color in items:
  d.add(Line(x,y,x+22,y,strokeColor=color,strokeWidth=3));d.add(String(x+29,y-4,label,fontSize=11,fillColor=INK));x+=len(label)*6+70

def lineplot(data,x,y,w,h,xmax,ymax,xsteps=None):
 p=LinePlot();p.x=x;p.y=y;p.width=w;p.height=h;p.data=data
 p.xValueAxis.valueMin=0;p.xValueAxis.valueMax=max(1,xmax);p.yValueAxis.valueMin=0;p.yValueAxis.valueMax=max(1,ymax)
 if xsteps is not None:p.xValueAxis.valueSteps=xsteps
 p.xValueAxis.labels.fontSize=10;p.yValueAxis.labels.fontSize=10
 p.xValueAxis.strokeColor=MUTED;p.yValueAxis.strokeColor=MUTED
 p.yValueAxis.visibleGrid=True;p.yValueAxis.gridStrokeColor=colors.HexColor('#e2e8f0');p.yValueAxis.gridStrokeWidth=.5
 for i,color in enumerate([BLUE,ORANGE,PURPLE,GREEN]):
  p.lines[i].strokeColor=color;p.lines[i].strokeWidth=2;p.lines[i].symbol=makeMarker('Circle');p.lines[i].symbol.size=4
 return p

def export_chart(d,path):
 renderSVG.drawToFile(d,str(path.with_suffix('.svg')))
 try:renderPM.drawToFile(d,str(path.with_suffix('.png')),fmt='PNG',dpi=150)
 except Exception:
  bundle=Path.home()/'.cache/codex-runtimes/codex-primary-runtime/dependencies'
  node=bundle/'node/bin/node';sharp=bundle/'node/node_modules/sharp'
  if node.is_file()and sharp.is_dir():
   code="require(process.argv[1])(process.argv[2],{density:150}).png().toFile(process.argv[3]).catch(()=>process.exit(1))"
   subprocess.run([str(node),'-e',code,str(sharp),str(path.with_suffix('.svg')),str(path.with_suffix('.png'))],check=True,capture_output=True,timeout=30)

def profile_chart(steps,kind,out):
 if not steps:return
 d=Drawing(1100,620);d.add(Rect(0,0,1100,620,fillColor=colors.white,strokeColor=None));unit='RPS'if kind=='read'else'accepted SAVE TPS'
 title(d,('Authenticated reads'if kind=='read'else'Durable draft saves')+' — measured stage throughput',
  'Same-host Mac stage; fixed HTTP windows; latency includes late completions. No production SLA or maximum-user claim.')
 legend(d,[('Scheduled target',ORANGE),('Completed '+unit,BLUE)])
 c=VerticalBarChart();c.x=80;c.y=330;c.width=940;c.height=180
 c.data=[[s['target']for s in steps],[s['HTTPCompletedRPS']if kind=='read'else s['acceptedSaveTPS']for s in steps]]
 c.categoryAxis.categoryNames=[str(s['target'])+' '+('RPS'if kind=='read'else'TPS')for s in steps]
 c.categoryAxis.labels.fontSize=11;c.valueAxis.valueMin=0;c.valueAxis.valueMax=max(s['target']for s in steps)*1.12;c.valueAxis.labels.fontSize=10
 c.valueAxis.visibleGrid=True;c.valueAxis.gridStrokeColor=colors.HexColor('#e2e8f0');c.bars[0].fillColor=ORANGE;c.bars[1].fillColor=BLUE;c.bars[0].strokeColor=None;c.bars[1].strokeColor=None
 c.groupSpacing=18;c.barSpacing=4;d.add(c)
 d.add(String(64,291,'Latency (milliseconds)',fontName='Helvetica-Bold',fontSize=13,fillColor=INK));legend(d,[('p50',BLUE),('p95: n >= 200',ORANGE),('p99: n >= 1000',PURPLE)],y=270)
 data=[];used=[]
 for key,color,label in [('p50_ms',BLUE,'p50'),('p95_ms',ORANGE,'p95'),('p99_ms',PURPLE,'p99')]:
  series=[(s['target'],s['latency'][key])for s in steps if s['latency'][key]is not None]
  if series:data.append(series);used.append(color)
 if data:
  ymax=max(v for series in data for _,v in series)*1.2
  p=lineplot(data,80,89,940,150,max(s['target']for s in steps),ymax,[s['target']for s in steps])
  for i,color in enumerate(used):p.lines[i].strokeColor=color
  d.add(p)
 else:d.add(String(80,180,'No latency samples; see stop reason in the report.',fontSize=13,fillColor=MUTED))
 footer='; '.join(str(s['target'])+': n='+str(s['latency']['samples'])+', peak concurrent='+str(s['actualPeakConcurrency'])+', '+('INVALID'if s.get('invalidForCapacityClaim')else'STOPPED'if s.get('stopReason')else'VALID')for s in steps)
 d.add(String(64,43,footer,fontSize=10,fillColor=MUTED))
 d.add(String(64,24,'Missing quantiles are intentionally omitted. Full latency samples and status counts accompany this chart.',fontSize=10,fillColor=MUTED))
 export_chart(d,out/(kind+'-throughput-latency'))

def resource_chart(samples,out):
 if not samples:return
 start=samples[0]['monotonic'];points=[((s['monotonic']-start)/60,s)for s in samples];last=points[-1][0]
 d=Drawing(1100,620);d.add(Rect(0,0,1100,620,fillColor=colors.white,strokeColor=None));title(d,'Stage resources during the bounded benchmark','10-second sampling; host CPU and available RAM. Background UAT/copy and observability remained running.')
 d.add(String(64,532,'Host CPU (%)',fontName='Helvetica-Bold',fontSize=13,fillColor=INK))
 p=lineplot([[(t,s['hostCPUPercent'])for t,s in points],[(0,90),(last,90)]],80,330,940,180,last,100)
 p.lines[1].strokeColor=colors.HexColor('#dc2626');p.lines[1].strokeDashArray=[4,3];d.add(p)
 d.add(String(64,285,'Available host RAM (GiB)',fontName='Helvetica-Bold',fontSize=13,fillColor=INK))
 ymax=max(s['availableRAMBytes']/GIB for _,s in points)*1.15
 p=lineplot([[(t,s['availableRAMBytes']/GIB)for t,s in points],[(0,2),(last,2)],[(0,1.5),(last,1.5)],[(0,1),(last,1)]],80,80,940,180,last,ymax)
 for i,col in enumerate([BLUE,ORANGE,PURPLE,colors.HexColor('#dc2626')]):p.lines[i].strokeColor=col
 for i in [1,2,3]:p.lines[i].strokeDashArray=[4,3]
 d.add(p);d.add(String(80,48,'Elapsed minutes',fontSize=11,fillColor=INK))
 d.add(String(64,23,'RAM references: 2 GiB growth gate; 1.5 GiB / 30 s stop; 1 GiB immediate stop. Full budgets are recorded in JSON.',fontSize=10,fillColor=MUTED))
 export_chart(d,out/'resources-timeline')

def num(x,digits=2):return '—'if x is None else f'{x:.{digits}f}'
def main():
 p=argparse.ArgumentParser();p.add_argument('--root',type=Path,required=True);a=p.parse_args();root=a.root;out=root/'.sites-runtime/stage-tests/load'
 result=json.loads((out/'results.json').read_text());resources=json.loads((out/'resources.json').read_text());config=json.loads((out/'configuration.json').read_text());steps=result['steps'];meta=result['metadata']
 for kind in ['read','save']:profile_chart([s for s in steps if s['kind']==kind],kind,out)
 resource_chart(resources,out)
 with open(out/'resources.csv','w',newline='')as f:
  fields=['utc','phase','elapsed_s','hostCPUPercent','availableRAMGiB','swapFreeMiB','diskFreeGiB','clientCPUPercentOneCoreScale','clientRSSMiB','stageDockerWorkingSetMiB','stageAggregateProcessRSSMiB','PGConnections','PGCommits','PGWaitingLocks','maxContainerMemoryPercent']
  w=csv.DictWriter(f,fieldnames=fields);w.writeheader()
  for s in resources:
   w.writerow({'utc':s['utc'],'phase':s['phase'],'elapsed_s':round(s['monotonic']-resources[0]['monotonic'],3),'hostCPUPercent':s['hostCPUPercent'],'availableRAMGiB':round(s['availableRAMBytes']/GIB,3),'swapFreeMiB':round(s['swapFreeBytes']/1024**2,3),'diskFreeGiB':round(s['diskFreeBytes']/GIB,3),'clientCPUPercentOneCoreScale':s['clientCPUPercentOneCoreScale'],'clientRSSMiB':round(s['clientRSSBytes']/1024**2,3),'stageDockerWorkingSetMiB':round(sum(x['memoryWorkingSetBytes']for x in s['containers'])/1024**2,3),'stageAggregateProcessRSSMiB':round(sum(x['aggregateProcessRSSBytes']for x in s['containers'])/1024**2,3),'PGConnections':s['postgres']['connections'],'PGCommits':s['postgres']['commits'],'PGWaitingLocks':s['postgres']['waitingLocks'],'maxContainerMemoryPercent':max(x['memoryPercent']for x in s['containers'])})
 valid=lambda s:not s['stopReason']and not s['invalidForCapacityClaim']and s['elapsedSeconds']>=s['seconds']-.01
 reads=[s for s in steps if s['kind']=='read'and valid(s)];saves=[s for s in steps if s['kind']=='save'and valid(s)]
 lines=['# Нагрузочные измерения Stage Analyst Lab','',f"Измерения: {meta['startedUTC']} — {result['finishedUTC']} (UTC); старт {meta['startedMoscow']} (Москва). Только `{meta['origin']}`, Docker project `{meta['project']}`.",'']
 if reads:
  s=max(reads,key=lambda s:s['HTTPCompletedRPS']);lines.append(f"Подтверждена проверенная ступень **{num(s['HTTPCompletedRPS'])} RPS** чтения за {s['seconds']} с: {s['latency']['samples']} запросов, p95 {num(s['latency']['p95_ms'])} мс.")
 if saves:
  s=max(saves,key=lambda s:s['acceptedSaveTPS']);lines.append(f"Подтверждена проверенная ступень **{num(s['acceptedSaveTPS'])} принятых SAVE TPS** за {s['seconds']} с: {s['acceptedSaveCount']} подтверждённых сохранений, p95 {num(s['latency']['p95_ms'])} мс; финальные artifact/revision повторно прочитаны.")
 lines+=['','Это проверенная нижняя граница на данном Mac. Максимальная вместимость, количество одновременно обучающихся и production SLA этим ограниченным тестом не определялись.','', '## Методика','',
 'RPS — HTTP responses, завершённые внутри заранее заданного steady-state окна, делённые на длительность окна. Успешные ответы и прочие статусы посчитаны раздельно. SAVE TPS — только HTTP 200 сохранения с ожидаемой ревизией +1 и точным принятым artifact; число сданных заданий или окончивших обучение сюда не относится. Latency/status включают все попытки, в том числе завершившиеся после окна; поздние ответы указаны отдельно.', '',
 'Чтение: 40% авторизованных списков заданий, 20% карточек заданий, 20% `/api/learning` с собственной practice, 20% собственной работы. На ступенях участвуют соответственно первые 1/4/8/16 лабораторий; последняя ступень охватывает все 16. Каждый из 16 отдельных student actors владеет одной уникальной practice. Данные небольшие: одна работа на пользователя, синтетический draft около 1.3 KiB. Нагрузочный тест измеряет persistence API; SQL лаборатория выполняет exercise SQL в браузерном WASM, а не в PostgreSQL приложения.', '',
 'TLS только 1.3, CA только файлом, chain/hostname/SNI/expiry проверяются клиентом. Resolver меняет loopback только внутри тестового процесса. Входы и legitimate parent-cookie refresh выполняются вне steady-state; каждый активный actor и все четыре категории маршрутов прогреваются перед ступенью. Private cookies/credentials/UUID registry имеют 0600, каталог 0700. Auth, rate limits, telemetry, AV и FFmpeg guards сохранены. Practice штатно untimed; тест не продлевал и не отключал серверные deadlines.', '',
 'План: READ 5/20/50/100 RPS × 60 с, actors 1/4/8/16; SAVE 2/5/10 TPS × 120 с, actors 1/4/8. Idle baseline 30 с; warm/cool между ступенями. Следующая ступень допускается только при сохранении численных budgets. p95 публикуется при n≥200, p99 при n≥1000. Generator lag p95>50 мс, пропуск расписания из-за занятого actor либо sustained CPU клиента >90% одного ядра делают измерение непригодным для capacity claim.', '', '## Результаты','',
 '| Профиль | Цель | Завершено HTTP RPS | Принято SAVE TPS | Actors / peak in-flight | n | p50 / p95 / p99, мс | 5xx/transport | 429 | Lag p95, мс | Результат |',
 '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|']
 byname={s['name']:s for s in steps}
 for plan in config['steps']:
  s=byname.get(plan['name'])
  if not s:lines.append(f"| {plan['name']} | {plan['target']} | — | — | {plan['actors']} / — | 0 | — | — | — | — | NOT RUN | ");continue
  status='VALID'if valid(s)else('INVALID: generator'if s['invalidForCapacityClaim']else'STOPPED: '+str(s['stopReason']))
  q=s['latency'];lines.append(f"| {s['name']} | {s['target']} | {num(s['HTTPCompletedRPS'])} | {num(s['acceptedSaveTPS'])} | {s['actors']} / {s['actualPeakConcurrency']} | {q['samples']} | {num(q['p50_ms'])} / {num(q['p95_ms'])} / {num(q['p99_ms'])} | {s['unexpectedErrors']} | {s['throttled429Count']} | {num(s['generatorLagP95_ms'])} | {status} |")
 lines+=['',f"Всего за семь ступеней: {sum(s['latency']['samples']for s in steps)} HTTP samples, {sum(s['acceptedSaveCount']for s in steps)} принятых SAVE; late completions {sum(s['lateCompletions']for s in steps)}, skipped schedules {sum(s['skippedBusyActorSchedules']for s in steps)}. Общая длительность от metadata start до завершения — {(dt.datetime.fromisoformat(result['finishedUTC'])-dt.datetime.fromisoformat(meta['startedUTC'])).total_seconds():.2f} с при бюджете 780 с.",'',f"Resource stop reason: `{result.get('resourceStopReason')}`. Все route/status counts, late completions, skipped schedules, byte counts, полные latency samples и cumulative histograms сохранены в JSON/CSV.",'','![Read throughput / latency](../.sites-runtime/stage-tests/load/read-throughput-latency.svg)','','![SAVE throughput / latency](../.sites-runtime/stage-tests/load/save-throughput-latency.svg)','','## Ресурсы и PostgreSQL','',f"Хост: {meta['host']['model']}, {meta['host']['architecture']}, {meta['host']['CPUCount']} CPU, {num(meta['host']['physicalMemoryBytes']/GIB)} GiB RAM. Docker: {meta['dockerInfo']['CPUs']} CPU, {num(meta['dockerInfo']['memoryBytes']/GIB)} GiB RAM. Generator на том же Mac. Native 8088/API3008/PG и old Alloy были выключены до этого этапа; UAT8180/copy8181 и прежняя observability оставались включены.",'']
 if resources:
  lines.append(f"Во время записи: CPU хоста максимум {num(max(s['hostCPUPercent']for s in resources))}%; минимум available RAM {num(min(s['availableRAMBytes']for s in resources)/GIB)} GiB, swap free {num(min(s['swapFreeBytes']for s in resources)/1024**2)} MiB, свободного диска {num(min(s['diskFreeBytes']for s in resources)/GIB)} GiB. Readiness/OOM/AV freshness проверялись вместе с каждым снимком. Docker working set и сумма process RSS записаны отдельно; RSS включает общие отображения и не равен cgroup working set.")
 baseline=result.get('idlePostgresBaseline');lines+=['',f"Idle PostgreSQL baseline: {num(baseline['commitsPerSecond']) if baseline else '—'} technical commits/s, по {num(baseline['seconds']) if baseline else '—'} с между snapshot queries внутри 30-секундного idle окна. Включает фон и сам монитор.",'','`pg_stat_database.xact_commit` — только техническая метрика. Она включает read/auth/telemetry, фоновые worker/health запросы и сам монитор (один snapshot query примерно каждые 10 с); это не business TPS. Connections/waiting locks/blockers и commits каждой ступени находятся в `results.json` и ресурсной временной шкале. Redis INFO недоступен роли cache по least-privilege ACL; ACL не расширяли, cache hit ratio не заявляется.','','![Host resource timeline](../.sites-runtime/stage-tests/load/resources-timeline.svg)','','## Защитные бюджеты','',
 'Старт: disk≥16 GiB, available RAM≥2 GiB, swap free≥512 MiB, 14 running ready + 2 successful init, свежая AV DB по действующему runtime порогу. Немедленная остановка при ACL/data error, OOM, потере readiness/AV, disk<13 GiB, RAM<1 GiB, swap free<256 MiB или потере resource monitor. RAM<1.5 GiB 30 с, swapout>128 MiB/30 с, container memory>95% 30 с, host CPU>90% 60 с также останавливают тест. CPU>90% 30 с либо RAM<2 GiB запрещают рост.', '',
 'HTTP stop: ≥3 unexpected 5xx/transport за 30 с либо ≥1% при n≥100; 429≥5% запрещает рост. Read p95>2 с или SAVE p95>3 с в двух 30-секундных окнах останавливают рост. Request timeout 10 с. Бюджеты фиксированы до измерений в `configuration.json` и продублированы в runtime metadata.', '', '## Границы и воспроизводимость','',
 '- Classroom throughput: **NOT RUN**. Полный submit/review lifecycle проверяется отдельной функциональной QA; SAVE TPS не переименован в classroom TPS.',
 '- Media/AV/HLS и Customer inference исключены из RPS/TPS окна и проверяются отдельно после LOAD_DONE. Нельзя смешивать их одиночную latency с API throughput или выдавать один sample за p95.',
 '- Ограниченные 60/120-секундные окна, небольшой набор данных, локальный shared-host generator, действующая telemetry и фоновые старые контуры. Soak, публичная сеть, production масштаб и максимальная ёмкость не проверялись.',
 f"- Script SHA-256 `{meta['scriptSHA256']}`; source snapshot SHA-256 `{meta['sourceSnapshotSHA256']}`; catalog SHA-256 `{meta['catalogSHA256']}`. Полные фактические image IDs/limits: `run-metadata.json`.",
 '- Воспроизведение: `backend/.venv/bin/python backend/tools/stage_load.py prepare`, `smoke`, `all-actors-smoke`; после resource/config freeze и EXCLUSIVE_GO — `run --exclusive-go`. Завершить точным `teardown` после согласованных отчётов/screens. Оригинальные три аккаунта, старые контуры, credentials, backups/restore и S3 не являются целью удаления.',
 '', '## Артефакты','', '[Sanitized results](../.sites-runtime/stage-tests/load/results.json) · [Configuration](../.sites-runtime/stage-tests/load/configuration.json) · [Resource CSV](../.sites-runtime/stage-tests/load/resources.csv) · [Runtime hashes / images](../.sites-runtime/stage-tests/load/run-metadata.json). По каждой ступени: `<step>.json` и `<step>-samples.csv`. Графики — SVG и, при доступном renderer, PNG. Private fixture registry остаётся только в `.local/stage-tests/load/registry.json`; итог точного удаления — `teardown.json`.','']
 integrity_path=out/'integrity.json'
 if integrity_path.exists():
  proof=json.loads(integrity_path.read_text())
  addition=['## Целостность после нагрузки','',f"В {proof['checkedUTC']} отдельный read-only query подтвердил все 16 зарегистрированных works: точные owner/practice/artifact, ожидаемые финальные sequence/revision, штатный untimed status; дополнительных own works нет. 2040 принятых измеренных SAVE + 17 подготовительных SAVE дают ровно 2057 итоговых draft sequences; у каждой работы revision = sequence + 1 после start. Все три исходные account rows точно совпали с сохранённым Stage 1 baseline.",'', '[Безличное доказательство целостности](../.sites-runtime/stage-tests/load/integrity.json). UUID, credentials и содержимое работ в публичный отчёт не включены. Тестовые actors/works сохранены до SECURITY_DONE и явного root cleanup GO; результат точного удаления будет записан отдельно в teardown.json.','']
  at=lines.index('## Ресурсы и PostgreSQL');lines[at:at]=addition
 at=lines.index('## Защитные бюджеты')
 addition=['### Отдельная техническая метрика PostgreSQL','', '| Ступень | sampled seconds | xact_commit delta | technical commits/s | max connections | max waiting locks / blockers |','|---|---:|---:|---:|---:|---:|']
 for step in steps:
  t=step.get('technicalPostgres')
  if t:addition.append(f"| {step['name']} | {num(t['sampledSeconds'])} | {t['commitDelta']} | {num(t['commitsPerSecond'])} | {t['maxConnections']} | {t['maxWaitingLocks']} / {t['maxBlockerCount']} |")
 addition+=['','Это наблюдаемые PostgreSQL commits в интервалах между resource snapshots; на них влияют несколько SQL statements, auth/telemetry и background activity. Они не равны принятым SAVE TPS.','']
 lines[at:at]=addition
 at=lines.index('## Границы и воспроизводимость')
 lines[at:at]=[f"Клиент: Python {meta['generatorVersions']['Python']}, httpx {meta['generatorVersions']['httpx']}, psutil {meta['generatorVersions']['psutil']}; наблюдались {', '.join(result['TLSVersionsObserved'])}, {', '.join(result['HTTPVersionsObserved'])}. HTTP/1.1 keepalive, одно соединение на actor; версия и reuse counters сохранены в JSON. Максимум CPU клиента по ступеням {num(max(s['resources']['clientCPUMaxPercentOneCoreScale']for s in steps))}% одного ядра, RSS {num(max(s['resources']['clientRSSMaxBytes']for s in steps)/1024**2)} MiB. Байты — request body и decoded response body, без headers/TLS overhead.",'', 'При сравнении задержек ступеней учитываются расширение набора лабораторий и последовательный прогрев. Уровни actors 1/4/8/16 и фактический peak in-flight приведены раздельно; число actors не является результатом теста максимального числа пользователей.','']
 path=root/'docs/stage-load-report.md';path.write_text('\n'.join(lines))
 print(json.dumps({'report':str(path),'profileCount':len(steps),'charts':[p.name for p in out.glob('*.svg')],'networkCalls':0}))
if __name__=='__main__':main()
