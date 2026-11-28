import {expect,test} from "bun:test";
import {Database} from "bun:sqlite";
import {HostedDisk,mountFor,parseQuotaUsage,projectQuotaReason} from "../../apps/worker/src/hosted-disk";

// Unit tests only: commands are captured, never run. Real quota behaviour is verified on a Linux XFS host.
const mountinfo=[
 "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
 "30 22 8:16 / /data rw,relatime shared:2 - xfs /dev/sdb rw,attr2,inode64,prjquota",
 "31 22 8:32 / /data/docker rw,relatime shared:3 - xfs /dev/sdc rw,attr2,inode64,noquota",
 "32 22 8:48 / /srv/with\\040space rw - xfs /dev/sdd rw,pquota",
].join("\n");

test("the longest matching mount decides whether project quotas apply",()=>{
 expect(projectQuotaReason("/data/luna-worker",mountFor("/data/luna-worker",mountinfo))).toBeUndefined();
 expect(projectQuotaReason("/data/docker/overlay2",mountFor("/data/docker/overlay2",mountinfo))).toBe("/data/docker is not mounted with prjquota");
 expect(projectQuotaReason("/home/luna",mountFor("/home/luna",mountinfo))).toBe("/home/luna is on ext4, not XFS");
 expect(mountFor("/dataset",mountinfo)?.mountPoint).toBe("/");
 expect(projectQuotaReason("/srv/with space/w",mountFor("/srv/with space/w",mountinfo))).toBeUndefined();
});

test("quota usage is read from xfs_quota's used-blocks column in KiB",()=>{
 expect(parseQuotaUsage("/dev/sdb   2048   0   20971520   00 [--------] /data\n")).toBe(2048*1024);
 expect(parseQuotaUsage("")).toBeUndefined();
});

test("quota commands run in a privileged helper and pass paths as arguments, never inside the script",async()=>{
 const calls:string[][]=[];const db=new Database(":memory:");
 const disk=new HostedDisk(db as never,async args=>{calls.push(args);return "/dev/sdb 1024 0 20 00 [--] /data";},{dataRoot:"/data/w",imageDigest:"sha256:img",network:"luna-execution"});
 const scope={agentId:"a",shadowId:"s"};
 await disk.apply(scope,"/data/w/home",20);
 expect(calls).toHaveLength(0);// not ready: nothing runs
 disk.readiness={dataDiskQuota:true,systemDiskLimit:true,networkIsolation:true,reasons:[]};
 const evil="/data/w/home; rm -rf /";
 await disk.apply(scope,evil,20);
 const args=calls[0]!;
 expect(args.slice(0,9)).toEqual(["run","--rm","--privileged","--pid=host","--network","none","--user","0:0","--entrypoint"]);
 expect(args.at(-4)).toBe("luna-quota");expect(args.slice(-3)).toEqual([evil,"100000","20"]);
 expect(args.find(a=>a.startsWith("set -e"))).not.toContain(evil);
 expect(disk.projectId(scope)).toBe(100000);expect(disk.projectId({agentId:"a",shadowId:"t"})).toBe(100001);
 expect(await disk.usage(scope,"/data/w/home")).toBe(1024*1024);
 await disk.remove(scope,"/nonexistent");expect(disk.projectId(scope)).toBe(100002);
 await expect(disk.apply(scope,"/x",0)).rejects.toThrow("invalid_disk_limit");
});

test("system disk and network options apply only where the host supports them",async()=>{
 const disk=new HostedDisk(new Database(":memory:") as never,async()=>"",{dataRoot:"/d",imageDigest:"sha256:i",network:"n"});
 expect(disk.systemDiskArgs(20)).toEqual([]);
 disk.readiness={...disk.readiness,systemDiskLimit:true};
 expect(disk.systemDiskArgs(20)).toEqual(["--storage-opt","size=20G"]);expect(disk.systemDiskArgs(undefined)).toEqual([]);
 expect(HostedDisk.networkCreateArgs("n")).toEqual(["network","create","-o","com.docker.network.bridge.enable_icc=false","n"]);
});

test("readiness reports each unmet guarantee instead of failing the Worker",async()=>{
 const disk=new HostedDisk(new Database(":memory:") as never,async args=>{
  if(args[0]==="network")return JSON.stringify([{Options:{}}]);
  return JSON.stringify({Driver:"overlay2",DockerRootDir:"/var/lib/docker",DriverStatus:[["Backing Filesystem","extfs"]]});
 },{dataRoot:"/d",imageDigest:"sha256:i",network:"luna-execution"});
 const readiness=await disk.check();
 expect(readiness.networkIsolation).toBe(false);
 expect(readiness.reasons.some(r=>r.includes("container-to-container"))).toBe(true);
 expect(readiness.dataDiskQuota).toBe(false);expect(readiness.systemDiskLimit).toBe(false);
});
