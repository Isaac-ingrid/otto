import { cpus, freemem, totalmem } from "node:os";
import { stat, statfs } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { MachineStatsResultMessage, Pressure } from "@isaac2ingrid/protocol";
import { collectDescendants } from "./descendants.ts";

type Stats = Omit<MachineStatsResultMessage,"t"|"re">;
type Root = {workerId:string;pid:number};
type Sample = {pid:number;ppid:number;rssMB:number;cpuPercent:number};
const MB = 1024*1024;
const clamp = (value:number)=>Math.max(0,Math.min(100,Math.round(value*10)/10));
function ticks() {
  return cpus().reduce(({idle,total},{times:t})=>({
    idle:idle+t.idle,total:total+t.idle+t.user+t.nice+t.sys+t.irq
  }),{idle:0,total:0});
}
export function cpuDelta(a:ReturnType<typeof ticks>,b:ReturnType<typeof ticks>) {
  return b.total>a.total ? clamp(100*(1-(b.idle-a.idle)/(b.total-a.total))) : 0;
}

async function bounded<T>(sample: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([sample, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("resource sample timeout")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export async function resources(repos:readonly {path:string}[], diskStat = statfs) {
  const deadline = Date.now() + 2000;
  const disks:Stats["disks"]=[];
  const volumes=new Set<bigint>();
  for (const repo of repos) {
    if (Date.now() >= deadline) break;
    if (/^[\\/]{2}/.test(repo.path) || disks.length>=128) continue;
    try {
      const {dev}=await bounded(stat(repo.path,{bigint:true}), 500);
      if (volumes.has(dev)) continue;
      const fs=await bounded(diskStat(repo.path), 500);
      if (!fs.blocks) continue;
      volumes.add(dev);
      disks.push({scope:"volume-"+volumes.size,freeMB:fs.bavail*fs.bsize/MB,totalMB:fs.blocks*fs.bsize/MB});
    } catch { /* An unavailable checkout has no observable volume. */ }
  }
  return {memory:{totalMB:totalmem()/MB,availableMB:freemem()/MB},disks};
}

export class PressureDetector {
  value:Pressure="unknown";
  private candidate:Pressure="unknown";
  private count=0;
  observe({memory,disks}:Pick<Stats,"memory"|"disks">):Pressure {
    const free=Math.min(memory.availableMB/memory.totalMB,...disks.map(d=>d.freeMB/d.totalMB));
    const next=free<0.05 || (this.value==="critical" && free<0.08) ? "critical" :
      free<0.12 || (this.value==="high" && free<0.16) ? "high" : "normal";
    if (this.candidate!==next) { this.candidate=next; this.count=0; }
    if (++this.count>=2 || (this.value==="unknown" && next==="normal")) this.value=next;
    return this.value;
  }
}

export function aggregateWorkers(roots:Root[], rows:Sample[], cores:number) {
  const index = new Map(rows.map(r=>[r.pid,r]));
  const groups = new Map<string,Set<number>>();
  for (const root of roots) {
    if (!index.has(root.pid) || root.pid<=1 || root.pid===process.pid) continue;
    const ids=groups.get(root.workerId) ?? new Set<number>();
    ids.add(root.pid);
    for (const child of collectDescendants(root.pid,rows)) ids.add(child.pid);
    groups.set(root.workerId,ids);
  }
  return [...groups].slice(0,512).map(([workerId,ids])=>{
    let rssMB=0,cpu=0;
    for (const id of ids) {
      const row=index.get(id)!;
      rssMB+=row.rssMB;
      cpu+=row.cpuPercent;
    }
    return {workerId,cpuPercent:clamp(cpu/Math.max(1,cores)),rssMB};
  });
}

// Fixed numeric columns only. No arguments, usernames, executable names or environments.
async function processRows():Promise<Sample[]> {
  const win=process.platform==="win32";
  const {stdout}=await promisify(execFile)(win?"powershell.exe":"ps",win?
    ["-NoProfile","-NonInteractive","-Command",
      // PerfFormattedData can lag new worker launches. Match creation time as well as PID.
      `$ErrorActionPreference='Stop'
       function Read-OttoCpuRows {
         Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,WorkingSetSize,UserModeTime,KernelModeTime
       }
       $first=@{}
       Read-OttoCpuRows | ForEach-Object { $first[$_.ProcessId]=$_ }
       $clock=[Diagnostics.Stopwatch]::StartNew()
       Start-Sleep -Milliseconds 220
       $latest=Read-OttoCpuRows
       $elapsed=[Math]::Max(1,$clock.ElapsedMilliseconds)
       foreach ($p in $latest) {
         $old=$first[$p.ProcessId]
         if ($old -and $old.CreationDate -eq $p.CreationDate) {
           $ticks=([double]$p.UserModeTime+$p.KernelModeTime)-([double]$old.UserModeTime+$old.KernelModeTime)
           $cpu=($ticks/(100*$elapsed)).ToString([Globalization.CultureInfo]::InvariantCulture)
           '{0} {1} {2} {3}' -f $p.ProcessId,$p.ParentProcessId,$p.WorkingSetSize,$cpu
         }
       }`] :
    ["-axo","pid=,ppid=,rss=,%cpu="],{timeout:5500,windowsHide:true,env:{...process.env,LC_ALL:"C"}});
  return stdout.trim().split(/\r?\n/).flatMap(line=>{
    const [pid,ppid,rss,cpuPercent]=line.trim().split(/\s+/).map(Number);
    return pid && ppid!==undefined && rss!==undefined && cpuPercent!==undefined &&
      [pid,ppid,rss,cpuPercent].every(Number.isFinite)
      ? [{pid,ppid,rssMB:rss/(win?MB:1024),cpuPercent}]:[];
  });
}

export async function machineStats(repos:{path:string}[],live:()=>Root[]):Promise<Stats> {
  const roots=live();
  const before=ticks();
  const [data,rows,after]=await Promise.all([resources(repos),roots.length?bounded(processRows(), 5600).catch(()=>[]):[],
    delay(200).then(ticks)]);
  const active=live();
  const workers=aggregateWorkers(roots.filter(r=>active.some(a=>a.workerId===r.workerId && a.pid===r.pid)),rows,cpus().length);
  return {...data,sampledAt:Date.now(),cpuPercent:cpuDelta(before,after),workers};
}
