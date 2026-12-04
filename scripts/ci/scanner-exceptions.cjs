// Every scanner exception is rule specific and says who answers for it and until when. See SECURITY.md.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_DAYS = 180;
const NOTE = /owner=[\w-]+ expires=(\d{4}-\d{2}-\d{2})/;
const INLINE = /(^|[\s/#*])(nosem(grep)?|gitleaks:allow|trivy:ignore|hadolint (global )?ignore=)/;
const UNNAMED_SEMGREP = /(^|[\s/#*])nosem(grep)?(?!(grep)?:\s*\S)/;
const IGNORE_LISTS = new Set(['.trivyignore', '.gitleaksignore']);
const WHOLESALE = new Set(['.semgrepignore', '.gitleaks.toml', '.trivyignore.yaml', 'trivy.yaml', '.hadolint.yaml']);

const isException = (file, line) => {
    if (IGNORE_LISTS.has(path.basename(file))) return line.trim() !== '' && !line.trim().startsWith('#');
    if (file.startsWith('.zap/') && /^\s*(-\s+)?ruleId:/.test(line)) return true;
    return INLINE.test(line);
};

const reviewProblem = (note, today) => {
    const date = note && new Date(`${note[1]}T00:00:00Z`);
    if (!date || Number.isNaN(date.getTime())) return 'missing "owner=<login> expires=YYYY-MM-DD"';
    const days = (date - new Date(today.toISOString().slice(0, 10))) / 86_400_000;
    if (days < 0) return `expired on ${note[1]}`;
    return days > MAX_DAYS ? `review date is more than ${MAX_DAYS} days ahead` : null;
};

const findViolations = (files, today = new Date()) => files.flatMap(({ path: file, text }) => {
    if (file.endsWith('.md')) return [];
    if (WHOLESALE.has(path.basename(file))) return [`${file}: not allowed; exceptions name one rule at a time`];
    const lines = text.split('\n');
    return lines.flatMap((line, index) => {
        if (!isException(file, line)) return [];
        const at = `${file}:${index + 1}`;
        if (UNNAMED_SEMGREP.test(line)) return [`${at}: name the rule being ignored`];
        const problem = reviewProblem(NOTE.exec(line) ?? NOTE.exec(lines[index - 1] ?? ''), today);
        return problem ? [`${at}: ${problem}`] : [];
    });
});

const repositoryFiles = () => execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    .split('\0')
    .filter((file) => file && fs.existsSync(file) && fs.statSync(file).isFile())
    .map((file) => ({ path: file, text: fs.readFileSync(file, 'utf8') }));

if (require.main === module) {
    const violations = findViolations(repositoryFiles());
    for (const violation of violations) console.error(`scanner-exceptions: ${violation}`);
    process.exitCode = violations.length ? 1 : 0;
}

module.exports = { findViolations };
