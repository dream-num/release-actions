import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { detectChangedTargets, loadConfigFile, parseChangedFilesInput } from './engine.mjs';

function writeGithubOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  appendFileSync(outputPath, `${name}<<__DETECT_EOF__\n${serialized}\n__DETECT_EOF__\n`, 'utf8');
}

function writeSummary(result) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [
    '### Changed Target Detection',
    '',
    `- **Head**: \`${result.head}\``,
    `- **Changed targets**: ${result.changedTargets.length > 0 ? result.changedTargets.map((t) => `\`${t}\``).join(', ') : '_none_'}`,
    '',
    '| Target | Changed | Reason | Base | Sample Matched Files |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const [name, info] of Object.entries(result.targets)) {
    const sample = info.matchedFiles.slice(0, 3).map((f) => `\`${f}\``).join(', ') || '-';
    const extra = info.matchedFiles.length > 3 ? ` (+${info.matchedFiles.length - 3})` : '';
    lines.push(
      `| \`${name}\` | ${info.changed ? 'yes' : 'no'} | \`${info.reason}\` | \`${info.base ? info.base.slice(0, 12) : '-'}\` | ${sample}${extra} |`,
    );
  }
  lines.push('');
  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

export function runCli(env = process.env) {
  const configPath = String(env.INPUT_CONFIG ?? '').trim();
  if (!configPath) {
    throw new Error('detect-changed-targets requires input "config"');
  }
  const headRef = String(env.INPUT_HEAD_REF ?? 'HEAD').trim() || 'HEAD';
  const baseRef = String(env.INPUT_BASE_REF ?? '').trim();
  const targetBasesRaw = String(env.INPUT_TARGET_BASES ?? '').trim();
  const targetBases = targetBasesRaw ? JSON.parse(targetBasesRaw) : {};
  if (typeof targetBases !== 'object' || targetBases === null || Array.isArray(targetBases)) {
    throw new Error('input "target-bases" must be a JSON object mapping target names to base refs');
  }
  const changedFiles = parseChangedFilesInput(env.INPUT_CHANGED_FILES ?? '');

  const config = loadConfigFile(configPath);
  const result = detectChangedTargets({
    config,
    headRef,
    baseRef,
    targetBases,
    changedFiles,
  });

  writeGithubOutput('result', JSON.stringify(result));
  writeGithubOutput('changed-targets', JSON.stringify(result.changedTargets));
  writeGithubOutput('any-changed', result.anyChanged ? 'true' : 'false');
  writeSummary(result);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
