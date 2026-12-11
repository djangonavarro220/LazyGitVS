const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULT_LAZYGIT_GIT, parseSimpleYaml, readLazyGitConfig } = require('../out/lazygitConfig');
const {
  collectCustomCommandKeys,
  customCommandMatchesPanel,
  customCommandsForPanel,
  parseCustomCommands,
  parseSimpleGitArgv,
  renderCustomCommandTemplate,
  splitCommandWords,
} = require('../out/customCommands');

const sampleYaml = `
git:
  autoFetch: false
customCommands:
  - key: 'M'
    context: 'commits'
    description: 'Amend commit without edit'
    command: 'git commit --amend --no-edit'
    output: popup
  - key: 'X'
    context: 'files, localBranches'
    description: 'Greet file and branch'
    command: "git show {{.SelectedFile.Name | quote}} -- {{.SelectedBranch.Name}}"
    output: terminal
    prompts:
      - type: 'confirm'
        title: 'Proceed?'
        body: 'Confirm running command'
      - type: 'input'
        key: 'TagName'
        title: 'Tag'
        initialValue: 'v1.0.0'
`;

const parsed = parseSimpleYaml(sampleYaml);
assert.strictEqual(parsed.git.autoFetch, false);
assert.strictEqual(parsed.customCommands.length, 2);
assert.strictEqual(parsed.customCommands[1].prompts.length, 2);
assert.strictEqual(parsed.customCommands[1].prompts[1].key, 'TagName');

assert.strictEqual(DEFAULT_LAZYGIT_GIT.autoFetch, true);

const specs = parseCustomCommands([
  null,
  { key: '', command: 'echo skip' },
  { key: 'a', command: '' },
  ...parsed.customCommands,
]);
assert.strictEqual(specs.length, 2);
assert.strictEqual(specs[0].output, 'popup');
assert.strictEqual(specs[1].output, 'terminal');

assert.strictEqual(customCommandMatchesPanel('global', 'tags', false), true);
assert.strictEqual(customCommandMatchesPanel('commits', 'commits', false), true);
assert.strictEqual(customCommandMatchesPanel('commits', 'commits', true), false);
assert.strictEqual(customCommandMatchesPanel('commitFiles', 'commits', true), true);
assert.strictEqual(customCommandMatchesPanel('files, localBranches', 'branches', false), true);
assert.strictEqual(customCommandMatchesPanel('files, localBranches', 'remotes', false), false);

assert.deepStrictEqual(collectCustomCommandKeys(parsed.customCommands), ['M', 'X']);
assert.strictEqual(customCommandsForPanel(parsed.customCommands, 'commits', false).length, 1);
assert.strictEqual(customCommandsForPanel(parsed.customCommands, 'commits', true).length, 0);

const rendered = renderCustomCommandTemplate(
  "git log {{.SelectedCommit.Hash}} -- {{.SelectedFile.Name | quote}} '{{.Form.TagName}}' \"{{.SelectedBranch.Name}}\"",
  {
    selectedCommitHash: 'abc1234',
    selectedFile: "weird file's name.txt",
    selectedBranch: 'feat/$var',
    form: { TagName: "v1'2" },
  },
);
assert(rendered.includes("git log abc1234"));
assert(rendered.includes("'weird file'\\''s name.txt'"));
assert(rendered.includes("'v1'\\''2'"));
assert(rendered.includes('"feat/\\$var"'));

assert.deepStrictEqual(splitCommandWords(`git commit -m "hello \\"world\\"" 'foo bar'`), ['git', 'commit', '-m', 'hello "world"', 'foo bar']);
assert.strictEqual(splitCommandWords(`git commit -m "unterminated`), undefined);

assert.deepStrictEqual(parseSimpleGitArgv(`git show --stat "a b.txt"`), ['show', '--stat', 'a b.txt']);
assert.strictEqual(parseSimpleGitArgv(`git status && rm -rf /`), undefined);
assert.strictEqual(parseSimpleGitArgv(`git log | cat`), undefined);
assert.strictEqual(parseSimpleGitArgv(`echo git status`), undefined);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgvs-custom-cmd-'));
const cfgPath = path.join(dir, 'config.yml');
const prev = process.env.LG_CONFIG_FILE;
fs.writeFileSync(cfgPath, sampleYaml);
process.env.LG_CONFIG_FILE = cfgPath;
try {
  const loaded = readLazyGitConfig();
  assert.strictEqual(loaded.git.autoFetch, false);
  assert.strictEqual(loaded.customCommands.length, 2);
} finally {
  if (prev === undefined) delete process.env.LG_CONFIG_FILE;
  else process.env.LG_CONFIG_FILE = prev;
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('customCommands tests passed');
