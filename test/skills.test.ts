import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

const versions = () => readdirSync(SKILLS_DIR).filter((name) => !name.endsWith(".tmp"));

describe("skills do time", () => {
  it("sem repositório configurado, nada muda", async () => {
    assert.equal(await teamSkills(undefined), undefined);
  });

  it("entrega só o que está commitado na main: branch e arquivo não commitado não chegam", async () => {
    const repo = makeSkillsRepo("skills-main");
    const main = git(repo, "rev-parse", "main");
    const first = await teamSkills(repo);
    assert.equal(first?.commit, main);
    assert.equal(first?.pluginDir, join(SKILLS_DIR, main));
    assert.ok(existsSync(join(first!.pluginDir, ".claude-plugin", "plugin.json")));
    assert.ok(existsSync(join(first!.pluginDir, "skills", "revisao", "SKILL.md")));
    assert.equal(first?.mode, "# Modo do time\n\nversão 1");

    git(repo, "checkout", "-q", "-b", "rascunho");
    commitMode(repo, "versão da branch\n");
    writeFileSync(join(repo, "MODO.md"), "editado sem commit\n");
    const again = await teamSkills(repo);
    assert.equal(again?.commit, main);
    assert.equal(again?.mode, "# Modo do time\n\nversão 1");
    assert.equal(readFileSync(join(again!.pluginDir, "MODO.md"), "utf8"), "# Modo do time\n\nversão 1\n");
  });

  it("um commit novo na main vale no turno seguinte, e só as últimas versões ficam", async () => {
    const repo = makeSkillsRepo("skills-novas");
    for (const version of [2, 3, 4, 5]) {
      const commit = commitMode(repo, `versão ${version}\n`);
      const skills = await teamSkills(repo);
      assert.equal(skills?.commit, commit);
      assert.equal(skills?.mode, `versão ${version}`);
    }
    assert.ok(versions().length <= 3, `ficaram ${versions().length} versões`);
    assert.ok(versions().includes(git(repo, "rev-parse", "main")));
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
