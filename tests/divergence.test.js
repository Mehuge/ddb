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
      assert.equal(stat.mode & 0o777, 0o750);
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
