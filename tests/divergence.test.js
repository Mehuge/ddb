'use strict';
/**
 * Divergence fixes: Node behaviour brought in line with Blood ddb
 * (self-healing, cat order/corruption, directory restore, clean/rm
 * preview semantics, list/verify --when scope, auth fail-closed).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fsp = require('fs').promises;
const zlib = require('zlib');

const { makeTmpDir, writeFixtures, runDdb } = require('./helpers');
const AuthDb = require('../lib/auth-db');

async function blobFiles(dest) {
  const found = [];
  async function walk(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      if (entry.isFile() && /^[0-9a-f]{60}\.[0-9]+$/.test(entry.name)) found.push(full);
    }
  }
  await walk(path.join(dest, 'files.db'));
  return found;
}

async function backupOk(dest, src, setname = 'test', extra = []) {
  const r = runDdb(['backup', dest, `--set-name=${setname}`, `--source=${src}`, ...extra]);
  assert.equal(r.code, 0, `backup failed:\n${r.stdout}\n${r.stderr}`);
  return r;
}

describe('self-healing blobs', () => {
  let src, dest, cleanup;
  before(async () => {
    const srcTmp = await makeTmpDir('heal-src');
    const destTmp = await makeTmpDir('heal-dest');
    src = srcTmp.dir; dest = destTmp.dir;
    cleanup = async () => { await srcTmp.cleanup(); await destTmp.cleanup(); };
    await writeFixtures(src, { 'a.txt': 'alpha\n', 'sub/b.txt': 'beta beta beta\n' });
    await backupOk(dest, src);
  });
  after(() => cleanup());

  it('rerun rewrites a missing blob', async () => {
    const blobs = await blobFiles(dest);
    await fsp.unlink(blobs[0]);
    const damaged = runDdb(['verify', dest, '--set-name=test']);
    assert.notEqual(damaged.code, 0, 'verify should fail with a missing blob');
    await backupOk(dest, src);
    const healed = runDdb(['verify', dest, '--set-name=test']);
    assert.equal(healed.code, 0, `verify after heal failed:\n${healed.stdout}`);
  });

  it('plain rerun leaves a truncated blob, --check-hash heals it', async () => {
    const blobs = await blobFiles(dest);
    const victim = blobs[0];
    const original = await fsp.readFile(victim);
    await fsp.writeFile(victim, original.subarray(0, Math.max(1, original.length / 3)));
    await backupOk(dest, src);
    assert.notEqual(runDdb(['verify', dest, '--set-name=test']).code, 0,
      'plain rerun should not read a corrupt-but-present blob');
    await backupOk(dest, src, 'test', ['--check-hash']);
    assert.equal(runDdb(['verify', dest, '--set-name=test']).code, 0,
      '--check-hash rerun should heal the truncated blob');
  });

  it('identical new file heals an appended-garbage blob; cat reports CORRUPT', async () => {
    const content = 'same content, twice\n'.repeat(50);
    await writeFixtures(src, { 'copy-a.txt': content });
    await backupOk(dest, src);
    // Corrupt copy-a's blob by appending garbage after the gzip data.
    const catBefore = runDdb(['cat', dest, '--set-name=test', 'copy-a.txt']);
    assert.equal(catBefore.stdout, content);
    let corrupted = null;
    for (const blob of await blobFiles(dest)) {
      const inflated = zlib.gunzipSync(await fsp.readFile(blob)).toString();
      if (inflated == content) corrupted = blob;
    }
    assert.ok(corrupted, 'blob for copy-a.txt not found');
    await fsp.appendFile(corrupted, 'HELLO\n');

    const catted = runDdb(['cat', dest, '--set-name=test', 'copy-a.txt']);
    assert.notEqual(catted.code, 0, 'cat of appended-garbage blob should fail');
    assert.equal(catted.stdout, content, 'genuine content should still stream');
    assert.ok(catted.stderr.includes('CORRUPT'), `expected CORRUPT:\n${catted.stderr}`);

    await writeFixtures(src, { 'copy-b.txt': content });
    await backupOk(dest, src);
    const healed = runDdb(['cat', dest, '--set-name=test', 'copy-a.txt']);
    assert.equal(healed.code, 0, `cat after identical-file heal failed:\n${healed.stderr}`);
    assert.equal(healed.stdout, content);
  });

  it('cat concatenates multiple paths in argument order', () => {
    const r = runDdb(['cat', dest, '--set-name=test', 'sub/b.txt', 'a.txt']);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, 'beta beta beta\nalpha\n');
    assert.notEqual(runDdb(['cat', dest, '--set-name=test', 'nope.txt']).code, 0);
    assert.notEqual(runDdb(['cat', dest, '--set-name=test', 'sub']).code, 0);
  });
});

describe('directory restore fidelity', () => {
  it('restores directory mode and mtime after the children', async () => {
    const srcTmp = await makeTmpDir('dir-src');
    const destTmp = await makeTmpDir('dir-dest');
    const restTmp = await makeTmpDir('dir-rest');
    try {
      await writeFixtures(srcTmp.dir, { 'sub/file.txt': 'x\n' });
      const sub = path.join(srcTmp.dir, 'sub');
      const when = new Date('2020-01-02T03:04:05Z');
      await fsp.chmod(sub, 0o750);
      await fsp.utimes(sub, when, when);
      await backupOk(destTmp.dir, srcTmp.dir);
      const r = runDdb(['restore', destTmp.dir, '--set-name=test', `--output=${restTmp.dir}`]);
      assert.equal(r.code, 0, `restore failed:\n${r.stderr}`);
      const stat = await fsp.stat(path.join(restTmp.dir, 'sub'));
      // Windows has no POSIX mode bits: chmod/stat report 0o666
      // regardless, so only the mtime half is meaningful there.
      if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o750);
      assert.equal(Math.floor(stat.mtimeMs / 1000), Math.floor(when.getTime() / 1000));
    } finally {
      await srcTmp.cleanup(); await destTmp.cleanup(); await restTmp.cleanup();
    }
  });
});

describe('clean and rm preview semantics', () => {
  let src, dest, cleanup;
  before(async () => {
    const srcTmp = await makeTmpDir('clean-src');
    const destTmp = await makeTmpDir('clean-dest');
    src = srcTmp.dir; dest = destTmp.dir;
    cleanup = async () => { await srcTmp.cleanup(); await destTmp.cleanup(); };
    await writeFixtures(src, { 'a.txt': 'alpha\n', 'sub/nested.txt': 'nested\n' });
    await backupOk(dest, src, 'alpha');
    await writeFixtures(src, { 'a.txt': 'alpha, longer\n' });
    await new Promise(resolve => setTimeout(resolve, 60));
    await backupOk(dest, src, 'alpha');
  });
  after(() => cleanup());

  async function plantOrphan() {
    const dir = path.join(dest, 'files.db', 'ff', 'ff');
    await fsp.mkdir(dir, { recursive: true });
    const orphan = path.join(dir, `${'f'.repeat(60)}.4`);
    await fsp.writeFile(orphan, zlib.gzipSync('junk'));
    return orphan;
  }

  it('clean previews by default and deletes only under --yes, keeping strays', async () => {
    const orphan = await plantOrphan();
    const stray = path.join(dest, 'files.db', 'stray.txt');
    await fsp.writeFile(stray, 'not a blob\n');
    for (const args of [['clean', dest], ['clean', dest, '--dry-run']]) {
      const r = runDdb(args);
      assert.equal(r.code, 0, `clean preview failed:\n${r.stderr}`);
      assert.ok(r.stdout.includes('WOULD REMOVE'), r.stdout);
      await fsp.access(orphan);
    }
    const cleaned = runDdb(['clean', dest, '--yes']);
    assert.equal(cleaned.code, 0);
    await assert.rejects(fsp.access(orphan));
    await fsp.access(stray);
    assert.notEqual(runDdb(['clean', dest, '--yes', '--dry-run']).code, 0);
  });

  it('clean refuses a corrupt index', async () => {
    const orphan = await plantOrphan();
    const backups = await fsp.readdir(path.join(dest, 'backups'));
    const stamp = backups.filter(name => name.startsWith('alpha.2')).sort()[0];
    await fsp.appendFile(path.join(dest, 'backups', stamp), 'GARBAGE LINE\n');
    const r = runDdb(['clean', dest, '--yes']);
    assert.notEqual(r.code, 0, 'clean should refuse a corrupt index');
    await fsp.access(orphan);
    // Put the index back for the rm tests.
    const indexPath = path.join(dest, 'backups', stamp);
    const text = await fsp.readFile(indexPath, 'utf8');
    await fsp.writeFile(indexPath, text.replace('GARBAGE LINE\n', ''));
    await fsp.unlink(orphan);
  });

  it('rm previews by default; --when current edits newest instance only', async () => {
    const preview = runDdb(['rm', dest, '--set-name=alpha', '--when=current', 'sub/nested.txt']);
    assert.equal(preview.code, 0, preview.stderr);
    assert.ok(preview.stdout.includes('WOULD REMOVE'), preview.stdout);

    const removed = runDdb(
      ['rm', dest, '--set-name=alpha', '--when=current', '--yes', 'sub/nested.txt']);
    assert.equal(removed.code, 0, removed.stderr);
    const backups = (await fsp.readdir(path.join(dest, 'backups')))
      .filter(name => name.startsWith('alpha.2')).sort();
    const oldest = await fsp.readFile(path.join(dest, 'backups', backups[0]), 'utf8');
    const newest = await fsp.readFile(
      path.join(dest, 'backups', backups[backups.length - 1]), 'utf8');
    const current = await fsp.readFile(path.join(dest, 'backups', 'alpha.current'), 'utf8');
    assert.ok(oldest.includes('sub/nested.txt'), 'older instance should keep the entry');
    assert.ok(!newest.includes('sub/nested.txt'), 'newest instance should lose the entry');
    assert.ok(!current.includes('sub/nested.txt'), 'current should be refreshed');
    assert.notEqual(
      runDdb(['rm', dest, '--set-name=alpha', '--yes', 'no-such-file.txt']).code, 0,
      'rm matching nothing should refuse');
  });
});

describe('list and verify --when scope', () => {
  let dest, cleanup;
  before(async () => {
    const srcTmp = await makeTmpDir('scope-src');
    const destTmp = await makeTmpDir('scope-dest');
    dest = destTmp.dir;
    cleanup = async () => { await srcTmp.cleanup(); await destTmp.cleanup(); };
    await writeFixtures(srcTmp.dir, { 'a.txt': 'alpha\n' });
    await backupOk(dest, srcTmp.dir, 'alpha');
    await writeFixtures(srcTmp.dir, { 'c.txt': 'gamma\n' });
    await backupOk(dest, srcTmp.dir, 'beta');
  });
  after(() => cleanup());

  it('list --when current lists every set', () => {
    const r = runDdb(['list', dest, '--when=current']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes('a.txt') && r.stdout.includes('c.txt'), r.stdout);
  });

  it('verify --when current verifies every set; unknown stamp errors', () => {
    const r = runDdb(['verify', dest, '--when=current']);
    assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes('alpha') && r.stdout.includes('beta'), r.stdout);
    assert.equal((r.stdout.match(/Verified/g) || []).length, 2, r.stdout);
    assert.notEqual(
      runDdb(['verify', dest, '--when=20260101T000000000Z']).code, 0);
  });
});

describe('auth fail-closed', () => {
  it('missing, malformed and empty auth.json all refuse to load', async () => {
    const tmp = await makeTmpDir('auth');
    try {
      const fn = path.join(tmp.dir, 'auth.json');
      await assert.rejects(new AuthDb({ fn }).load(), /no auth\.json/);
      await fsp.writeFile(fn, 'not json');
      await assert.rejects(new AuthDb({ fn }).load(), /not valid JSON/);
      await fsp.writeFile(fn, JSON.stringify({ keys: {} }));
      await assert.rejects(new AuthDb({ fn }).load(), /non-empty "keys"/);
      await fsp.writeFile(fn, JSON.stringify(
        { keys: { k: { userid: 'alice', allow: [] } } }));
      await assert.rejects(new AuthDb({ fn }).load(), /allow/);
      await fsp.writeFile(fn, JSON.stringify(
        { keys: { k: { userid: '../evil', allow: ['*'] } } }));
      await assert.rejects(new AuthDb({ fn }).load(), /userid/);
    } finally {
      await tmp.cleanup();
    }
  });

  it('valid auth.json authenticates by allow list', async () => {
    const tmp = await makeTmpDir('auth-ok');
    try {
      const fn = path.join(tmp.dir, 'auth.json');
      await fsp.writeFile(fn, JSON.stringify({ keys: {
        local: { userid: 'alice', allow: ['127.0.0.1'] },
        lan: { userid: 'bob', allow: ['10.0.0.0/8'] },
        any: { userid: 'carol', allow: ['*'] },
      } }));
      const db = new AuthDb({ fn });
      await db.load();
      assert.equal(db.authenticate({ key: 'local', address: '::ffff:127.0.0.1' }).userid, 'alice');
      assert.equal(db.authenticate({ key: 'local', address: '10.0.0.9' }), undefined);
      assert.equal(db.authenticate({ key: 'lan', address: '10.0.0.9' }).userid, 'bob');
      assert.equal(db.authenticate({ key: 'any', address: '203.0.113.7' }).userid, 'carol');
      assert.equal(db.authenticate({ key: 'wrong', address: '127.0.0.1' }), undefined);
    } finally {
      await tmp.cleanup();
    }
  });

  it('server refuses to start without auth.json', async () => {
    const tmp = await makeTmpDir('auth-server');
    try {
      const r = runDdb(['server', tmp.dir, '--port=14599', '--http']);
      assert.notEqual(r.code, 0);
      assert.ok((r.stdout + r.stderr).includes('auth.json'), r.stdout + r.stderr);
    } finally {
      await tmp.cleanup();
    }
  });
});

describe('bug fixes 2026-12-31', () => {
  let src, dest, cleanup;
  before(async () => {
    const srcTmp = await makeTmpDir('bug-src');
    const destTmp = await makeTmpDir('bug-dest');
    src = srcTmp.dir; dest = destTmp.dir;
    cleanup = async () => { await srcTmp.cleanup(); await destTmp.cleanup(); };
    await writeFixtures(src, {
      'top.txt': 'top\n',
      'sub/inside.txt': 'inside\n',
      'other/outside.txt': 'outside\n',
    });
  });
  after(() => cleanup());

  it('--comment writes the comment, not # undefined', async () => {
    await backupOk(dest, src, 'commented', ['--comment', 'Before refactor']);
    const index = await fsp.readFile(
      path.join(dest, 'backups', 'commented.current'), 'utf8');
    assert.ok(index.includes('# Before refactor\n'), index);
    assert.ok(!index.includes('# undefined'), index);
  });

  it('global --subdir applies to every source', async () => {
    const src2Tmp = await makeTmpDir('bug-src2');
    try {
      await writeFixtures(src2Tmp.dir, {
        'top2.txt': 'top2\n', 'sub/inside2.txt': 'inside2\n',
      });
      const r = runDdb(['backup', dest, '--set-name=globalsub',
        '--subdir', 'sub', `--source=${src}`, `--source=${src2Tmp.dir}`]);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const list = runDdb(['list', dest, '--set-name=globalsub', '--when=current']);
      assert.ok(list.stdout.includes('sub/inside.txt'), list.stdout);
      assert.ok(list.stdout.includes('sub/inside2.txt'), list.stdout);
      assert.ok(!list.stdout.includes('top.txt'), list.stdout);
      assert.ok(!list.stdout.includes('other/outside.txt'), list.stdout);
    } finally { await src2Tmp.cleanup(); }
  });

  it('--subdir escaping the source is refused', async () => {
    const r = runDdb(['backup', dest, '--set-name=escape',
      `--source=${src}`, '--subdir', '../outside']);
    assert.notEqual(r.code, 0);
    assert.ok((r.stdout + r.stderr).includes('outside the source'),
      r.stdout + r.stderr);
  });

  it('--userid scopes restore, cat and rm', async () => {
    await backupOk(dest, src, 'userset');
    const userDir = path.join(dest, 'backups', 'alice');
    await fsp.mkdir(userDir, { recursive: true });
    for (const name of await fsp.readdir(path.join(dest, 'backups'))) {
      if (name.startsWith('userset.')) {
        await fsp.rename(path.join(dest, 'backups', name),
          path.join(userDir, name));
      }
    }
    const cat = runDdb(['cat', dest, '--set-name=userset',
      '--userid=alice', 'top.txt']);
    assert.equal(cat.code, 0, cat.stdout + cat.stderr);
    assert.equal(cat.stdout, 'top\n');
    const outTmp = await makeTmpDir('bug-out');
    try {
      const restore = runDdb(['restore', dest, '--set-name=userset',
        '--userid=alice', `--output=${outTmp.dir}`]);
      assert.equal(restore.code, 0, restore.stdout + restore.stderr);
      assert.equal(await fsp.readFile(
        path.join(outTmp.dir, 'top.txt'), 'utf8'), 'top\n');
    } finally { await outTmp.cleanup(); }
    const rm = runDdb(['rm', dest, '--set-name=userset',
      '--userid=alice', 'top.txt']);
    assert.equal(rm.code, 0, rm.stdout + rm.stderr);
    assert.ok(rm.stdout.includes('top.txt'), rm.stdout);
  });

  it('backup --clean --yes actually cleans', async () => {
    await backupOk(dest, src, 'cleanme');
    const orphanDir = path.join(dest, 'files.db', 'aa', 'bb');
    await fsp.mkdir(orphanDir, { recursive: true });
    const orphan = path.join(orphanDir, `${'a'.repeat(60)}.123`);
    await fsp.writeFile(orphan, 'orphan');
    const r = runDdb(['backup', dest, '--set-name=cleanme',
      `--source=${src}`, '--clean', '--yes']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    await assert.rejects(fsp.stat(orphan), /ENOENT/);
  });

  it('--older-than and --fast are refused, not ignored', async () => {
    for (const flag of [['--older-than', '7d'], ['--fast']]) {
      const r = runDdb(['backup', dest, '--set-name=x',
        `--source=${src}`, ...flag]);
      assert.notEqual(r.code, 0, flag.join(' '));
    }
  });

  it('verify --compare: missing blob is MISSING, missing original DELETED', async () => {
    await backupOk(dest, src, 'compareme');
    const blobs = await blobFiles(dest);
    let victim = null;
    for (const blob of blobs) {
      try {
        if (zlib.gunzipSync(await fsp.readFile(blob)).toString() == 'top\n') {
          victim = blob;
        }
      } catch {}
    }
    assert.ok(victim, 'blob for top.txt not found');
    await fsp.unlink(victim);
    const missing = runDdb(['verify', dest, '--set-name=compareme', '--compare']);
    assert.notEqual(missing.code, 0);
    assert.ok(missing.stdout.includes('MISSING'), missing.stdout);
    assert.ok(!missing.stdout.includes('DELETED'), missing.stdout);
    await backupOk(dest, src, 'compareme');
    await fsp.unlink(path.join(src, 'other', 'outside.txt'));
    const deleted = runDdb(['verify', dest, '--set-name=compareme', '--compare']);
    assert.notEqual(deleted.code, 0);
    assert.ok(deleted.stdout.includes('DELETED'), deleted.stdout);
  });
});

describe('.ddb.json backup config', () => {
  let work, cleanup;
  before(async () => {
    const tmp = await makeTmpDir('cfg');
    work = tmp.dir; cleanup = tmp.cleanup;
    await writeFixtures(work, {
      'src/a.txt': 'alpha\n', 'src/skip.log': 'skip\n',
      'src/sub/b.txt': 'beta\n', 'other/c.txt': 'gamma\n',
    });
    await fsp.writeFile(path.join(work, '.ddb.json'), JSON.stringify({
      destination: 'dest', setname: 'cfgset',
      sources: [{ src: 'src', filters: ['-*.log'] }],
      filters: ['-sub'],
    }));
  });
  after(() => cleanup());

  it('auto-reads .ddb.json in cwd', async () => {
    const r = runDdb(['backup'], { cwd: work });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const index = await fsp.readFile(
      path.join(work, 'dest', 'backups', 'cfgset.current'), 'utf8');
    assert.ok(index.includes('"a.txt"'), index);
    assert.ok(!index.includes('skip.log'), index);
    assert.ok(!index.includes('b.txt'), index);
  });

  it('--config names an alternate file; CLI flags override', async () => {
    await fsp.writeFile(path.join(work, 'alt.json'), JSON.stringify({
      destination: 'dest-alt', setname: 'altset', source: 'src',
    }));
    const r = runDdb(['backup', '--config', 'alt.json',
      '--set-name=cliset', `--source=${path.join(work, 'other')}`],
      { cwd: work });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const index = await fsp.readFile(
      path.join(work, 'dest-alt', 'backups', 'cliset.current'), 'utf8');
    assert.ok(index.includes('"c.txt"'), index);
    assert.ok(!index.includes('"a.txt"'), index);
  });

  it('missing explicit --config and invalid config are loud', async () => {
    const missing = runDdb(['backup', '--config', 'nope.json'], { cwd: work });
    assert.notEqual(missing.code, 0);
    await fsp.writeFile(path.join(work, 'bad.json'), '{not json');
    const bad = runDdb(['backup', '--config', 'bad.json'], { cwd: work });
    assert.notEqual(bad.code, 0);
    assert.ok((bad.stdout + bad.stderr).includes('invalid JSON'),
      bad.stdout + bad.stderr);
    await fsp.writeFile(path.join(work, 'bad2.json'),
      JSON.stringify({ sources: 'src' }));
    const bad2 = runDdb(['backup', '--config', 'bad2.json'], { cwd: work });
    assert.notEqual(bad2.code, 0);
  });
});
