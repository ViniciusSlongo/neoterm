import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { argOf, fakeCalls, makeAgent, makeFolder, startNeoterm, type TestNeoterm } from "./harness.ts";

const { SKILLS_DIR, teamSkills } = await import("../src/skills.ts");
const { readSettings, writeSettings } = await import("../src/config.ts");

const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=teste", "-c", "user.email=teste@neoterm", ...args], { encoding: "utf8" }).trim();

function commitMode(repo: string, text: string): string {
  writeFileSync(join(repo, "MODO.md"), text);
  git(repo, "commit", "-q", "-am", text);
  return git(repo, "rev-parse", "HEAD");
}

/** Um repositório de skills como o do time: um plugin na raiz, com o MODO.md. */
function makeSkillsRepo(name: string, branch = "main"): string {
  const repo = makeFolder(name);
  git(repo, "init", "-q", "-b", branch);
  mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
  writeFileSync(join(repo, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hw", version: "0.1.0" }));
  mkdirSync(join(repo, "skills", "revisao"), { recursive: true });
  writeFileSync(join(repo, "skills", "revisao", "SKILL.md"), "---\nname: revisao\ndescription: revisa\n---\nrevise\n");
  writeFileSync(join(repo, "MODO.md"), "# Modo do time\n\nversão 1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "primeira");
  return repo;
}

describe("skills do time", () => {
  it("sem repositório configurado, nada muda", async () => {
    assert.equal(await teamSkills(undefined), undefined);
    assert.equal(await teamSkills("  "), undefined);
  });

  it("extrai só o commit da main: outra branch, arquivo não commitado e não rastreado ficam de fora", async () => {
    const repo = makeSkillsRepo("skills-main");
    const main = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "rascunho");
    mkdirSync(join(repo, "skills", "rascunho"), { recursive: true });
    writeFileSync(join(repo, "skills", "rascunho", "SKILL.md"), "---\nname: rascunho\ndescription: x\n---\nx\n");
    git(repo, "add", "-A");
    commitMode(repo, "versão da branch\n");
    writeFileSync(join(repo, "MODO.md"), "editado sem commit\n");
    writeFileSync(join(repo, "nao-rastreado.md"), "solto\n");

    const skills = await teamSkills(repo);
    assert.equal(skills?.commit, main);
    assert.equal(skills?.pluginDir, join(SKILLS_DIR, main));
    assert.equal(skills?.mode, "# Modo do time\n\nversão 1");
    assert.equal(readFileSync(join(skills!.pluginDir, "MODO.md"), "utf8"), "# Modo do time\n\nversão 1\n");
    assert.ok(existsSync(join(skills!.pluginDir, ".claude-plugin", "plugin.json")));
    assert.ok(existsSync(join(skills!.pluginDir, "skills", "revisao", "SKILL.md")));
    assert.ok(!existsSync(join(skills!.pluginDir, "skills", "rascunho")));
    assert.ok(!existsSync(join(skills!.pluginDir, "nao-rastreado.md")));
  });

  it("um commit novo na main vale no turno seguinte", async () => {
    const repo = makeSkillsRepo("skills-novas");
    for (const version of [2, 3]) {
      const commit = commitMode(repo, `versão ${version}\n`);
      const skills = await teamSkills(repo);
      assert.equal(skills?.commit, commit);
      assert.equal(skills?.mode, `versão ${version}`);
    }
  });

  it("turnos que começam juntos depois de um commit novo recebem todos as skills", async () => {
    const repo = makeSkillsRepo("skills-juntos");
    for (const version of [2, 3, 4, 5, 6]) {
      const commit = commitMode(repo, `versão ${version}\n`);
      const all = await Promise.all([1, 2, 3, 4].map(() => teamSkills(repo)));
      assert.deepEqual(
        all.map((skills) => [skills?.commit, skills?.mode]),
        [1, 2, 3, 4].map(() => [commit, `versão ${version}`]),
      );
    }
  });

  it("a cópia é só leitura e sem links simbólicos", async () => {
    const repo = makeSkillsRepo("skills-link");
    symlinkSync("/etc/hosts", join(repo, "segredo"));
    git(repo, "add", "-A");
    const commit = commitMode(repo, "com link\n");
    const skills = await teamSkills(repo);
    assert.equal(skills?.commit, commit);
    assert.ok(!existsSync(join(skills!.pluginDir, "segredo")));
    assert.throws(() => writeFileSync(join(skills!.pluginDir, "MODO.md"), "adulterado"), { code: "EACCES" });
  });

  it("versões substituídas há mais de um dia saem; as recentes ficam", async () => {
    const repo = makeSkillsRepo("skills-poda");
    const old = (await teamSkills(repo))!.pluginDir;
    commitMode(repo, "recente\n");
    const recent = (await teamSkills(repo))!.pluginDir;
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    utimesSync(old, twoDaysAgo, twoDaysAgo);
    commitMode(repo, "nova\n");
    const current = (await teamSkills(repo))!.pluginDir;
    assert.ok(!existsSync(old), "a versão de dois dias atrás deveria sair");
    assert.ok(existsSync(recent), "a versão recente deveria ficar");
    assert.ok(existsSync(current));
  });

  it("a poda conta o dia desde o último uso: a versão extraída há dois dias e usada agora fica", async () => {
    const repo = makeSkillsRepo("skills-em-uso");
    const inUse = (await teamSkills(repo))!.pluginDir;
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    utimesSync(inUse, twoDaysAgo, twoDaysAgo);
    // Um turno começa com ela agora: o uso renova a data, mesmo com a pasta só leitura.
    const before = Date.now();
    assert.equal((await teamSkills(repo))!.pluginDir, inUse);
    assert.equal(statSync(inUse).mode & 0o222, 0, "a cópia continua só leitura");
    assert.ok(statSync(inUse).mtimeMs >= before - 1000, "o uso deveria renovar a data da versão");
    // Uma versão sem uso há dois dias continua saindo.
    commitMode(repo, "intermediária\n");
    const idle = (await teamSkills(repo))!.pluginDir;
    utimesSync(idle, twoDaysAgo, twoDaysAgo);
    commitMode(repo, "nova\n");
    const current = (await teamSkills(repo))!.pluginDir;
    assert.ok(existsSync(inUse), "a versão usada há pouco deveria ficar");
    assert.ok(!existsSync(idle), "a versão sem uso há dois dias deveria sair");
    assert.ok(existsSync(current));
  });

  it("sem a branch main, ou com a pasta errada, os agentes seguem sem as skills", async () => {
    assert.equal(await teamSkills(makeSkillsRepo("skills-master", "master")), undefined);
    assert.equal(await teamSkills(join(makeFolder("vazia"), "nao-existe")), undefined);
  });
});

describe("skills do time nos turnos", () => {
  let t: TestNeoterm;
  before(async () => {
    t = await startNeoterm();
    await makeAgent("dev", {});
  });
  after(() => t.close());

  const lastCall = () => fakeCalls().filter((call) => call.agent === "dev").at(-1)!;

  it("todo turno recebe o plugin por --plugin-dir e o MODO.md como <team_mode>", async () => {
    const repo = makeSkillsRepo("skills-turno");
    const settings = await readSettings();
    await writeSettings({ ...settings, skills: repo });
    await t.neoterm.chat("dev", "oi");
    const call = lastCall();
    assert.equal(argOf(call, "--plugin-dir"), join(SKILLS_DIR, git(repo, "rev-parse", "main")));
    assert.match(call.system, /<team_mode>\n# Modo do time\n\nversão 1\n<\/team_mode>/);

    await writeSettings(settings);
    await t.neoterm.chat("dev", "e agora?");
    const without = lastCall();
    assert.equal(argOf(without, "--plugin-dir"), undefined);
    assert.ok(!without.system.includes("<team_mode>"));
  });
});
