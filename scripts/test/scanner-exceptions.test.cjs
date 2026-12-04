const assert = require('node:assert/strict');
const test = require('node:test');
const { findViolations } = require('../ci/scanner-exceptions.cjs');

const TODAY = new Date('2026-01-10T12:00:00Z');
const NOTE = 'owner=maria expires=2026-03-01';
// Built here so that this file does not carry a real exception marker.
const SEMGREP = `nose${'mgrep'}`;

const check = (path, ...lines) => findViolations([{ path, text: lines.join('\n') }], TODAY);

test('an inline exception passes only with a named rule, an owner and a review date', () => {
    assert.deepEqual(check('a.js', `// ${NOTE}`, `run(); // ${SEMGREP}: rule.id`), []);
    assert.deepEqual(check('a.js', `run(); // ${SEMGREP}: rule.id ${NOTE}`), []);

    assert.match(check('a.js', `run(); // ${SEMGREP}: rule.id`)[0], /a\.js:1.*owner/);
    assert.match(check('a.js', `// ${NOTE}`, `run(); // ${SEMGREP}`)[0], /a\.js:2.*rule/);
    for (const marker of [`gitleaks${':allow'}`, `trivy${':ignore'}:AVD-1`, `hadolint ${'ignore'}=DL3000`]) {
        assert.equal(check('Dockerfile', `# ${marker}`).length, 1, marker);
        assert.deepEqual(check('Dockerfile', `# ${NOTE}`, `# ${marker}`), [], marker);
    }
});

test('an expired or too distant review date fails', () => {
    const at = (date) => check('.trivyignore', `# owner=maria expires=${date}`, 'CVE-2026-0001');

    assert.deepEqual(at('2026-01-10'), []);
    assert.deepEqual(at('2026-07-09'), []);
    assert.match(at('2026-01-09')[0], /expired/);
    assert.match(at('2026-07-10')[0], /180 days/);
    assert.match(at('2026-13-40')[0], /owner/);
});

test('every entry of an ignore list and every ZAP alert filter needs its own note', () => {
    assert.equal(check('.trivyignore', `# ${NOTE}`, 'CVE-2026-0001', 'CVE-2026-0002').length, 1);
    assert.equal(check('.gitleaksignore', 'abc:file:rule:1').length, 1);
    assert.equal(check('.zap/baseline.yaml', '      - ruleId: 10038').length, 1);
    assert.deepEqual(check('.zap/baseline.yaml', `      # ${NOTE}`, '      - ruleId: 10038'), []);
    assert.deepEqual(check('.trivyignore', '# comment', ''), []);
});

test('files that silence a scanner wholesale are refused', () => {
    for (const path of ['.semgrepignore', 'app/.gitleaks.toml', '.trivyignore.yaml', 'trivy.yaml', '.hadolint.yaml']) {
        assert.match(check(path, `# ${NOTE}`)[0], /not allowed/, path);
    }
});

test('code and documents without exceptions pass', () => {
    assert.deepEqual(check('a.js', 'const ignore = true; // plain comment'), []);
    assert.deepEqual(check('SECURITY.md', `Use ${SEMGREP}: rule.id`), []);
});
