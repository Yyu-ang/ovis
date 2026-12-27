/**
 * `ovis skill install|update|status|uninstall <ovis-report|ovis-coordinator>`
 * Installs the repo's skills into each detected agent client's skills folder on
 * this PC (or a `--ssh user@host` PC), idempotently: re-running updates the
 * copy in place and never duplicates the trigger line or touches other config.
 * Uninstall removes only the skill folder this command manages.
 */
import terminalSkill from "../../skills/ovis-terminal/SKILL.md" with { type: "text" };
import { lstatSync, unlinkSync, rmdirSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

export const SKILL_USAGE = `Usage: ovis skill install <ovis-report|ovis-coordinator> [--ssh user@host] [--client claude|codex|agents|pi|hermes]
       ovis skill update <ovis-report|ovis-coordinator> [--ssh user@host]
       ovis skill status [--ssh user@host]
       ovis skill uninstall <ovis-report|ovis-coordinator> [--ssh user@host]
       ovis skill show ovis-terminal
       ovis skill install|status|uninstall ovis-terminal --client claude|codex|agents|pi|hermes
Detects installed agent clients and installs into each one's skills folder.
Show prints Markdown. Other commands print one JSON line. Exit codes: 0 ok, 1 failed, 2 bad arguments.
`;
export const SKILL_HELP = `${SKILL_USAGE}\nSkills live in the Ovis repo (skills/) as the single source; install copies them per client.\n`;

const SKILLS = ["ovis-report", "ovis-coordinator"] as const;
type SkillName = (typeof SKILLS)[number];

const TRIGGER: Record<SkillName, string> = {
  "ovis-report": "When you finish important work, reach a real milestone, find something important, hit a blocker you cannot solve, or need the user's decision, proactively report with the ovis-report skill (`ovis report`). Do not report ordinary status or repeats.",
  "ovis-coordinator": "When asked to refine a Team Desk requirement, use the ovis-coordinator skill: investigate read-only, submit the structured plan with `ovis task submit-plan`, and wait for the person's confirmation before anything is dispatched.",
};

/** Client skills folders relative to home, plus the global instruction file that carries the trigger. */
const CLIENTS: readonly { id: string; skillsDir: string; detect: string; instructions?: string }[] = [
  { id: "claude", skillsDir: ".claude/skills", detect: ".claude", instructions: ".claude/CLAUDE.md" },
  { id: "codex", skillsDir: ".codex/skills", detect: ".codex", instructions: ".codex/AGENTS.md" },
  { id: "agents", skillsDir: ".agents/skills", detect: ".agents", instructions: ".agents/AGENTS.md" },
  { id: "pi", skillsDir: ".pi/agent/skills", detect: ".pi", instructions: ".pi/agent/AGENTS.md" },
  { id: "hermes", skillsDir: ".hermes/skills", detect: ".hermes" },
];

function skillSource(name: SkillName): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const base of [join(here, "..", "..", "skills"), join(here, "..", "..", "..", "skills"), join(process.cwd(), "skills")]) {
    const candidate = join(base, name);
    if (existsSync(join(candidate, "SKILL.md"))) return candidate;
  }
  return null;
}

function triggerBlock(name: SkillName): string {
  return `<!-- ovis-skill:${name} -->\n${TRIGGER[name]}\n<!-- /ovis-skill:${name} -->`;
}

function ensureTrigger(file: string, name: SkillName): void {
  mkdirSync(dirname(file), { recursive: true });
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const block = triggerBlock(name);
  const pattern = new RegExp(`<!-- ovis-skill:${name} -->[\\s\\S]*?<!-- /ovis-skill:${name} -->`);
  const next = pattern.test(current)
    ? current.replace(pattern, block)
    : `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}\n${block}\n`;
  if (next !== current) writeFileSync(file, next);
}

function removeTrigger(file: string, name: SkillName): void {
  if (!existsSync(file)) return;
  const current = readFileSync(file, "utf8");
  const pattern = new RegExp(`\\n?<!-- ovis-skill:${name} -->[\\s\\S]*?<!-- /ovis-skill:${name} -->\\n?`);
  const next = current.replace(pattern, "\n");
  if (next !== current) writeFileSync(file, next);
}

interface ClientResult { client: string; path: string; installed: boolean; version: string | null }

function skillVersion(dir: string): string | null {
  try {
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    return /^version:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "present";
  } catch { return null; }
}

function localClients(home: string, only: string | undefined): typeof CLIENTS {
  return CLIENTS.filter((client) => (only === undefined || client.id === only) && existsSync(join(home, client.detect)));
}

function runLocal(command: string, name: SkillName | null, home: string, only: string | undefined): unknown {
  const clients = localClients(home, only);
  if (command === "status") {
    return {
      clients: clients.map((client) => ({
        client: client.id,
        skills: SKILLS.map((skill): ClientResult => {
          const path = join(home, client.skillsDir, skill);
          const version = skillVersion(path);
          return { client: client.id, path, installed: version !== null, version };
        }),
      })),
    };
  }
  if (name === null) throw new Error("skill name required");
  if (clients.length === 0) throw new Error("No supported agent client detected on this PC (looked for .claude/.codex/.agents/.pi/.hermes)");
  const results: ClientResult[] = [];
  for (const client of clients) {
    const target = join(home, client.skillsDir, name);
    if (command === "uninstall") {
      rmSync(target, { recursive: true, force: true });
      if (client.instructions !== undefined) removeTrigger(join(home, client.instructions), name);
      results.push({ client: client.id, path: target, installed: false, version: null });
    } else {
      const source = skillSource(name);
      if (source === null) throw new Error(`Skill source skills/${name} not found next to this Ovis install`);
      mkdirSync(dirname(target), { recursive: true });
      rmSync(target, { recursive: true, force: true });
      cpSync(source, target, { recursive: true });
      if (client.instructions !== undefined) ensureTrigger(join(home, client.instructions), name);
      results.push({ client: client.id, path: target, installed: true, version: skillVersion(target) });
    }
  }
  return { skill: name, action: command, clients: results };
}

/** Remote: ship the skill folder with scp, then run the same layout logic over ssh with a small node script. */
function runRemote(command: string, name: SkillName | null, host: string, only: string | undefined): unknown {
  if (command !== "status" && name !== null && command !== "uninstall") {
    const source = skillSource(name);
    if (source === null) throw new Error(`Skill source skills/${name} not found next to this Ovis install`);
    const staged = spawnSync("scp", ["-r", source, `${host}:.ovis-skill-staging-${name}`], { encoding: "utf8" });
    if (staged.status !== 0) throw new Error(`scp to ${host} failed: ${(staged.stderr || "").trim()}`);
  }
  const script = `
const fs=require("fs"),path=require("path"),os=require("os");
const home=os.homedir(), command=${JSON.stringify(command)}, name=${JSON.stringify(name)}, only=${JSON.stringify(only ?? null)};
const CLIENTS=${JSON.stringify(CLIENTS)}, TRIGGER=${JSON.stringify(TRIGGER)}, SKILLS=${JSON.stringify(SKILLS)};
const clients=CLIENTS.filter(c=>(only===null||c.id===only)&&fs.existsSync(path.join(home,c.detect)));
const ver=d=>{try{const t=fs.readFileSync(path.join(d,"SKILL.md"),"utf8");const m=/^version:\\s*(.+)$/m.exec(t);return m?m[1].trim():"present"}catch{return null}};
if(command==="status"){console.log(JSON.stringify({host:${JSON.stringify(host)},clients:clients.map(c=>({client:c.id,skills:SKILLS.map(s=>{const p=path.join(home,c.skillsDir,s);const v=ver(p);return{client:c.id,path:p,installed:v!==null,version:v}})}))}));process.exit(0)}
if(clients.length===0){console.error("No supported agent client detected");process.exit(1)}
const out=[];
for(const c of clients){
  const target=path.join(home,c.skillsDir,name);
  if(command==="uninstall"){fs.rmSync(target,{recursive:true,force:true});
    if(c.instructions){const f=path.join(home,c.instructions);if(fs.existsSync(f)){const cur=fs.readFileSync(f,"utf8");fs.writeFileSync(f,cur.replace(new RegExp("\\\\n?<!-- ovis-skill:"+name+" -->[\\\\s\\\\S]*?<!-- /ovis-skill:"+name+" -->\\\\n?"),"\\n"))}}
    out.push({client:c.id,path:target,installed:false,version:null});
  }else{
    const src=path.join(home,".ovis-skill-staging-"+name);
    fs.mkdirSync(path.dirname(target),{recursive:true});fs.rmSync(target,{recursive:true,force:true});
    fs.cpSync(src,target,{recursive:true});
    if(c.instructions){const f=path.join(home,c.instructions);fs.mkdirSync(path.dirname(f),{recursive:true});
      const cur=fs.existsSync(f)?fs.readFileSync(f,"utf8"):"";
      const block="<!-- ovis-skill:"+name+" -->\\n"+TRIGGER[name]+"\\n<!-- /ovis-skill:"+name+" -->";
      const pat=new RegExp("<!-- ovis-skill:"+name+" -->[\\\\s\\\\S]*?<!-- /ovis-skill:"+name+" -->");
      fs.writeFileSync(f,pat.test(cur)?cur.replace(pat,block):cur+(cur===""||cur.endsWith("\\n")?"":"\\n")+"\\n"+block+"\\n");}
    out.push({client:c.id,path:target,installed:true,version:ver(target)});
  }
}
console.log(JSON.stringify({host:${JSON.stringify(host)},skill:name,action:command,clients:out}));
`;
  const ran = spawnSync("ssh", [host, "node", "-e", script], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`ssh ${host} failed: ${(ran.stderr || ran.stdout || "").trim()}`);
  return JSON.parse(ran.stdout.trim().split("\n").pop() ?? "null") as unknown;
}

// The terminal skill is opt-in. Never source it from the caller's working directory or edit global instructions.
function terminalCopy(home: string, action: string, clientId: string): unknown {
  const client = localClients(home, clientId)[0];
  if (!client) throw new Error("Choose one installed agent client");
  let dir = home;
  for (const component of [...client.skillsDir.split("/"), "ovis-terminal"]) {
    dir = join(dir, component);
    const item = lstatSync(dir, { throwIfNoEntry: false });
    if (item && !item.isDirectory()) throw new Error("Refusing a linked or non-directory skills path");
    if (!item && action === "install") mkdirSync(dir);
  }
  const path = join(dir, "SKILL.md");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("Refusing a linked skill");
  const matches = !!file && file.size === Buffer.byteLength(terminalSkill) && readFileSync(path, "utf8") === terminalSkill;
  if (action === "status") return { path, installed: !!file, matches };
  if (file && !matches) throw new Error("Different skill found. Review and back it up before replacing it.");
  if (action === "uninstall") {
    if (matches) {
      unlinkSync(path);
      try { rmdirSync(dir); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw err;
      }
    }
  } else if (!matches) {
    writeFileSync(path, terminalSkill, { flag: "wx" });
  }
  return { path, installed: action !== "uninstall" };
}

export async function runSkillCommand(
  args: readonly string[],
  deps: { home?: string; stdout?: (t: string) => void; stderr?: (t: string) => void } = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") { stdout(SKILL_HELP); return 0; }
  if (rest.includes("ovis-terminal")) {
    if (command === "show" && rest.length === 1) { stdout(terminalSkill); return 0; }
    if (!["install", "status", "uninstall"].includes(command) || rest.length !== 3 ||
        rest[0] !== "ovis-terminal" || rest[1] !== "--client" || !rest[2]) { stderr(SKILL_USAGE); return 2; }
    try {
      stdout(JSON.stringify(terminalCopy(deps.home ?? homedir(), command, rest[2])) + "\n");
      return 0;
    } catch (error) {
      stdout(JSON.stringify({ error: { code: "failed", message: error instanceof Error ? error.message : String(error) } }) + "\n");
      return 1;
    }
  }
  if (!["install", "update", "status", "uninstall"].includes(command)) { stderr(SKILL_USAGE); return 2; }
  const flag = (flagName: string): string | undefined => {
    const at = rest.indexOf(flagName);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const nameArg = rest.find((item) => !item.startsWith("--") && item !== flag("--ssh") && item !== flag("--client"));
  const name = nameArg === undefined ? null : (SKILLS as readonly string[]).includes(nameArg) ? nameArg as SkillName : undefined;
  if (name === undefined || (command !== "status" && name === null)) { stderr(SKILL_USAGE); return 2; }
  try {
    const ssh = flag("--ssh");
    const result = ssh === undefined
      ? runLocal(command, name, deps.home ?? homedir(), flag("--client"))
      : runRemote(command, name, ssh, flag("--client"));
    stdout(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    stdout(`${JSON.stringify({ error: { code: "failed", message: error instanceof Error ? error.message : String(error) } })}\n`);
    return 1;
  }
}
