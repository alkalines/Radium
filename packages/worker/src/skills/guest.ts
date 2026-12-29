import { z } from "zod";
import {
  WORKER_EDIT_OUTPUT_BYTES,
  WORKER_INSTRUCTION_BYTES,
  WORKER_SKILL_TIMEOUT_MS,
  skillNameSchema,
  skillResourceSchema,
  workerSkillResultSchema,
  workerInstructionSchema,
  type SkillReadOperation,
  type WorkerSkillResult,
} from "contracts/worker/tasks";
import type { SkillCatalogEntry } from "contracts/worker/skills";
import type { SandboxManager } from "../sandbox/manager";
import { catalogEntry, discoveryResult } from "./read";

// Fixed helper in the guest only. Isolated mode keeps the checkout off Python's import path.
// Input is data on stdin, never executable source. No home access or script execution.
const helper = String.raw`
import json, os, sys
from pathlib import Path
from itertools import islice
op=json.load(sys.stdin)
base=Path.cwd().resolve(strict=True)
limit=op["fileBytes"]
def confined(root, path):
    result=path.resolve(strict=True)
    result.relative_to(root)
    return result
def text(root, path, size, prefix=False):
    target=confined(root,path)
    if not target.is_file(): raise ValueError()
    with target.open("rb") as f: data=f.read(size+1)
    if len(data)>size:
        if not prefix: raise ValueError()
        return data[:size].decode("utf8","ignore")
    return data.decode("utf8")
def canonical(path):
    if path.resolve(strict=True)!=path or not path.is_dir(): raise ValueError()
    return path
def resources(folder):
    count=0
    for sub in ("assets","references","scripts"):
        start=folder/sub
        if start.is_symlink() or not start.is_dir(): continue
        for cwd,dirs,files in os.walk(start):
            count+=len(files)+len(dirs)
            if count>1024: return
            for name in files:
                path=Path(cwd)/name
                try:
                    if confined(folder,path).is_file(): yield path.relative_to(folder).as_posix()
                except (OSError,ValueError,RuntimeError): pass
def discover():
    try: guidance=text(base,base/"AGENTS.md",op["instructionBytes"],True)
    except (OSError,ValueError,RuntimeError): guidance=""
    entries=[]
    budget=512*1024
    for source in (".agents",".claude"):
        try: folders=sorted(islice(canonical(base/source/"skills").iterdir(),1024))
        except (OSError,ValueError,RuntimeError): continue
        for folder in folders:
            if len(entries)>=512: break
            try:
                canonical(folder)
                raw=text(folder,folder/"SKILL.md",limit)
                lines=raw.splitlines()
                if not lines or lines[0].rstrip()!="---": continue
                end=next(i for i in range(1,len(lines)) if lines[i].rstrip()=="---")
                entry=dict(name=folder.name,sourceId=source,header="\n".join(lines[:end+1]),
                    resources=sorted(islice(resources(folder),256)))
                size=len(json.dumps(entry))
                if size<=budget:
                    entries.append(entry)
                    budget-=size
            except (OSError,ValueError,RuntimeError,StopIteration): pass
    return dict(entries=entries,guidance=guidance)
def nested():
    file=confined(base,base/op["path"])
    if not file.is_file(): return []
    budget=op["instructionBytes"]
    entries=[]
    for parent in file.parents:
        if parent==base or budget<=0 or len(entries)>=128: break
        path=parent/"AGENTS.md"
        try: guidance=text(base,path,budget,True)
        except (OSError,ValueError,RuntimeError): continue
        if guidance.strip():
            entries.append(dict(path=path.relative_to(base).as_posix(),text=guidance))
            budget-=len(guidance.encode("utf8"))
    return entries
if op["tool"]=="nested": print(json.dumps(nested()))
elif op["tool"]=="discover_skills": print(json.dumps(discover()))
else:
    root=canonical(base/op["sourceId"]/"skills")
    folder=canonical(root/op["name"])
    source=text(folder,folder/"SKILL.md",limit)
    resource=op.get("resource")
    print(json.dumps(dict(directory=str(folder),source=source,
        content=text(folder,folder/resource,limit) if resource else None)))
`;

const guestEntry = z.object({
  sourceId: z.enum([".agents", ".claude"]),
  name: skillNameSchema,
  header: z.string().max(WORKER_EDIT_OUTPUT_BYTES),
  resources: z.array(z.string()).max(256),
});
const guestCatalog = z.object({
  guidance: z.string().max(WORKER_INSTRUCTION_BYTES),
  entries: z.array(z.unknown()).max(512),
});
const guestFile = z.object({
  directory: z.string(),
  source: z.string().max(WORKER_EDIT_OUTPUT_BYTES),
  content: z.string().nullable(),
});

function decodeCatalog(value: unknown) {
  const { entries, guidance } = guestCatalog.parse(value);
  const skills = new Map<string, SkillCatalogEntry>();
  for (const candidate of entries) {
    const parsed = guestEntry.safeParse(candidate);
    if (!parsed.success || skills.has(parsed.data.name)) continue;
    const { name, sourceId, header, resources } = parsed.data;
    const entry = catalogEntry(
      {
        scope: "project",
        sourceId,
        name,
        resources: resources.filter((path) => skillResourceSchema.safeParse(path).success),
      },
      header,
    );
    if (entry) skills.set(name, entry);
  }
  return discoveryResult([...skills.values()], guidance.trim() ? guidance : undefined);
}

async function runHelper(
  manager: Pick<SandboxManager, "runExecCapture">,
  name: string,
  cwd: string,
  operation: SkillReadOperation | { tool: "nested"; path: string },
): Promise<unknown> {
  const result = await manager.runExecCapture({
    name,
    cwd,
    argv: ["python3", "-I", "-S", "-c", helper],
    stdin: JSON.stringify({
      ...operation,
      fileBytes: WORKER_EDIT_OUTPUT_BYTES,
      instructionBytes: WORKER_INSTRUCTION_BYTES,
    }),
    timeoutMs: operation.tool === "nested" ? 3000 : WORKER_SKILL_TIMEOUT_MS[operation.tool],
    maxOutputBytes: 2 * 1024 * 1024,
  });
  if (result.exitCode !== 0 || result.timedOut || result.truncated)
    return { ok: false, code: "SKILL_UNAVAILABLE" };
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

export async function readGuestInstructions(
  manager: Pick<SandboxManager, "runExecCapture">,
  name: string,
  cwd: string,
  path: string,
) {
  const value = await runHelper(manager, name, cwd, { tool: "nested", path });
  return z.array(workerInstructionSchema).max(128).parse(value);
}

/** A missing guest runtime or invalid response fails closed; the host checkout is never consulted. */
export async function readGuestSkill(
  manager: Pick<SandboxManager, "runExecCapture">,
  name: string,
  cwd: string,
  operation: SkillReadOperation,
): Promise<WorkerSkillResult> {
  if (operation.scope !== "project") throw new Error("INVALID_SKILL_SCOPE");
  const value = await runHelper(manager, name, cwd, operation);
  if (typeof value === "object" && value && "ok" in value && value.ok === false)
    return { ok: false, code: "SKILL_UNAVAILABLE" };
  if (operation.tool === "discover_skills")
    return workerSkillResultSchema.parse(decodeCatalog(value));
  const file = guestFile.parse(value);
  const entry = catalogEntry(
    { scope: "project", sourceId: operation.sourceId, name: operation.name, resources: [] },
    file.source,
  );
  if (!entry) return { ok: false, code: "SKILL_UNAVAILABLE" };
  return workerSkillResultSchema.parse({
    ok: true,
    tool: operation.tool,
    skillDirectory: file.directory,
    content: operation.resource ? file.content : file.source,
  });
}
