import {it,expect} from "vitest";
import {aggregateWorkers,cpuDelta,PressureDetector,resources} from "../src/machine-stats.ts";
it("uses CPU deltas and counts each live descendant only once",()=>{
  expect(cpuDelta({idle:40,total:60},{idle:60,total:160})).toBe(80);
  const rows=[10,11,12,44].map(pid=>({pid,ppid:pid-1,cpuPercent:20,rssMB:12}));
  expect(aggregateWorkers([{workerId:"w",pid:10},{workerId:"w",pid:11}],rows,2))
    .toEqual([{workerId:"w",cpuPercent:30,rssMB:36}]);
});
it("deduplicates authorized volumes without exposing paths",async()=>{
  const {disks}=await resources([{path:process.cwd()},{path:process.cwd()+"/."}]);
  expect(disks).toHaveLength(1);
  expect(disks[0]?.scope).toBe("volume-1");
});
it("requires sustained memory or disk pressure and hysteresis on recovery",()=>{
  const detector=new PressureDetector();
  const read=(availableMB:number)=>detector.observe({memory:{totalMB:100,availableMB},disks:[]});
  expect([50,3,50,4,4,6,25,25].map(read)).toEqual(["normal","normal","normal","normal","critical","critical","critical","normal"]);
});

it("bounds a stalled volume read", async () => {
  const {disks} = await resources([{path:process.cwd()}], () => new Promise<never>(() => {}));
  expect(disks).toEqual([]);
}, 2000);
