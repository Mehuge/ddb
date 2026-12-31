'use strict';
/**
 * Tier 1 — Unit tests
 * Pure logic, no I/O, no subprocesses. Very fast.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const Filter    = require('../lib/filter');
const BackupLog = require('../lib/backup-log');
const HashFileSystemV5 = require('../lib/hash-filesystem-v5');

// ---------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------
describe('Filter', () => {
  describe('ignores()', () => {
    it('returns falsy for a path that is not excluded', () => {
      const f = new Filter({ filters: ['-node_modules'] });
      assert.ok(!f.ignores('src/index.js'));
    });

    it('returns truthy for an exact-name exclude', () => {
      const f = new Filter({ filters: ['-node_modules'] });
      assert.ok(f.ignores('node_modules'));
      assert.ok(f.ignores('a/node_modules'));
    });

    it('excludes using ** glob', () => {
      const f = new Filter({ filters: ['-**/*.log'] });
      assert.ok(f.ignores('logs/app.log'));
      assert.ok(f.ignores('app.log'));
      assert.ok(!f.ignores('app.js'));
    });

    it('last rule wins — include overrides earlier exclude', () => {
      const f = new Filter({ filters: ['-**', '+src/index.js'] });
      assert.ok(!f.ignores('src/index.js'), 'explicit include should pass');
      assert.ok(f.ignores('src/other.js'),  'everything else should be excluded');
    });

    it('include-all then exclude specific', () => {
      const f = new Filter({ filters: ['+**', '-*.secret'] });
      assert.ok(f.ignores('passwords.secret'));
      assert.ok(!f.ignores('README.md'));
    });

    it('handles Windows-style path separators', () => {
      const f = new Filter({ filters: ['-node_modules'] });
      assert.ok(f.ignores('node_modules\\package.json'));
    });

    it('**/ prefix matches at any depth', () => {
      const f = new Filter({ filters: ['-**/.git'] });
      assert.ok(f.ignores('.git'));
      assert.ok(f.ignores('sub/.git'));
      assert.ok(f.ignores('a/b/c/.git'));
      assert.ok(!f.ignores('.gitignore'));
      assert.ok(!f.ignores('a/b/c/.gitignore'));
    });

    it('no prefix matches at any depth', () => {
      const f = new Filter({ filters: ['-.git'] });
      assert.ok(f.ignores('.git'));
      assert.ok(f.ignores('sub/.git'));
      assert.ok(f.ignores('a/b/c/.git'));
      assert.ok(!f.ignores('.gitignore'));
      assert.ok(!f.ignores('a/b/c/.gitignore'));
    });

    it('**/ prefix with glob', () => {
      const f = new Filter({ filters: ['-**/.git*'] });
      assert.ok(f.ignores('.git'));
      assert.ok(f.ignores('sub/.git'));
      assert.ok(f.ignores('a/b/c/.git'));
      assert.ok(f.ignores('.gitignore'));
      assert.ok(f.ignores('a/b/c/.gitignore'));
    });

    it('no prefix with glob', () => {
      const f = new Filter({ filters: ['-*.log'] });
      assert.ok(f.ignores('app.log'));
      assert.ok(f.ignores('sub/app.log'));
      assert.ok(f.ignores('a/b/c/app.log'));
      assert.ok(!f.ignores('a.txt'));
      assert.ok(!f.ignores('sub/a.txt'));
    });

    it('trailing slash matches folder contents at any depth', () => {
      const f = new Filter({ filters: ['-dist/'] });
      assert.ok(!f.ignores('dist'), 'folder itself is kept');
      assert.ok(f.ignores('dist/bundle.js'));
      assert.ok(!f.ignores('a/dist'), 'nested folder itself is kept');
      assert.ok(f.ignores('a/dist/bundle.js'));
      assert.ok(!f.ignores('a/distx/bundle.js'));
    });

    it('pattern with a slash is anchored at the root', () => {
      const f = new Filter({ filters: ['-src/*.log'] });
      assert.ok(f.ignores('src/app.log'));
      assert.ok(!f.ignores('a/src/app.log'));
      assert.ok(!f.ignores('src/sub/app.log'));
      const rootOnly = new Filter({ filters: ['-/dist'] });
      assert.ok(rootOnly.ignores('dist/bundle.js'));
      assert.ok(!rootOnly.ignores('a/dist/bundle.js'));
    });

    it('whole-component matching, no prefix matches', () => {
      const f = new Filter({ filters: ['-*.log'] });
      assert.ok(!f.ignores('app.log.txt'));
      assert.ok(!f.ignores('sub/app.log.txt'));
    });

    it('regex metacharacters are literal', () => {
      assert.ok(new Filter({ filters: ['-what?.txt'] }).ignores('what?.txt'));
      assert.ok(!new Filter({ filters: ['-what?.txt'] }).ignores('whatx.txt'));
      assert.ok(new Filter({ filters: ['-a+b'] }).ignores('a+b'));
      assert.ok(!new Filter({ filters: ['-a+b'] }).ignores('aab'));
      assert.ok(new Filter({ filters: ['-[abc]'] }).ignores('[abc]'));
      assert.ok(!new Filter({ filters: ['-[abc]'] }).ignores('a'));
    });

    it('include rescues at any depth, last rule wins', () => {
      const f = new Filter({ filters: ['-*.log', '+keep.log'] });
      assert.ok(!f.ignores('sub/keep.log'));
      assert.ok(f.ignores('sub/other.log'));
    });

    it('directory exclude does not match longer names with same prefix', () => {
      const f = new Filter({ filters: ['-**/temp'] });
      assert.ok(f.ignores('temp'),              'exact dir entry');
      assert.ok(f.ignores('temp/foo.txt'),      'file inside temp');
      assert.ok(f.ignores('a/b/temp'),          'nested dir entry');
      assert.ok(f.ignores('a/b/temp/foo.txt'),  'file inside nested temp');
      assert.ok(!f.ignores('templates'),        'should NOT exclude templates');
      assert.ok(!f.ignores('templates/x.html'), 'should NOT exclude inside templates');
      assert.ok(!f.ignores('a/templates'),      'should NOT exclude nested templates');
    });

    it('directory exclude without ** also uses boundary', () => {
      const f = new Filter({ filters: ['-temp'] });
      assert.ok(f.ignores('temp'));
      assert.ok(f.ignores('temp/foo.txt'));
      assert.ok(!f.ignores('templates'));
    });

    it('empty filter list ignores nothing', () => {
      const f = new Filter({ filters: [] });
      assert.ok(!f.ignores('anything'));
    });

    it('filters reset in middle of list by -** (ignore all)', () => {
      const f = new Filter({ filters: [
        "-**/.vs",
        "-**/.svn",
        "-**/.git",
        "-**/logs",
        "-**/Debug",
        "-**/Release",
        "-**/temp",
        "-**/node_modules",
        "-**/dist",
        "-**/obj",
        "-**/bin/Release",
        "-**/bin/Debug",
        // filter is effectively reset here, everything is ignored except for the following explicitly included 
        "-**",
        "+Desktop",
        "+Documents" 
      ]});
      assert.ok(f.ignores('.git'));
      assert.ok(f.ignores('.gitignore'));
      assert.ok(f.ignores('logs/app.log'));
      assert.ok(f.ignores('src/node_modules/package.json'));
      assert.ok(f.ignores('templates/index.html'));
      assert.ok(!f.ignores('Desktop'));
      assert.ok(!f.ignores('Desktop/file.txt'));
      assert.ok(!f.ignores('Documents'));
      assert.ok(!f.ignores('Documents/file.txt'));
      assert.ok(f.ignores('.android'));
      assert.ok(f.ignores('.android/config'));
    });
  });
});

// ---------------------------------------------------------------------------
// BackupLog.parseWhen
// ---------------------------------------------------------------------------
describe('BackupLog.parseWhen', () => {
  it('returns "current" unchanged', () => {
    assert.equal(BackupLog.parseWhen('current'), 'current');
  });

  it('returns "running" unchanged', () => {
    assert.equal(BackupLog.parseWhen('running'), 'running');
  });

  it('strips dashes, colons and dots from ISO string', () => {
    const result = BackupLog.parseWhen('2024-08-15T12:00:00.000Z');
    assert.equal(result, '20240815T120000000Z');
  });

  it('accepts a Date object', () => {
    const d = new Date('2024-08-15T12:00:00.000Z');
    const result = BackupLog.parseWhen(d);
    assert.equal(result, '20240815T120000000Z');
  });

  it('defaults to "current" when called with no args', () => {
    assert.equal(BackupLog.parseWhen(), 'current');
  });
});

// ---------------------------------------------------------------------------
// BackupLog.ext2iso
// ---------------------------------------------------------------------------
describe('BackupLog.ext2iso', () => {
  it('converts a compact timestamp back to ISO-like string', () => {
    const result = BackupLog.ext2iso('20240815T120000000Z');
    assert.equal(result, '2024-08-15T12:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// BackupLog.parse
// ---------------------------------------------------------------------------
describe('BackupLog.parse', () => {
  it('parses a HEADER line', () => {
    const entry = BackupLog.parse('V2 type mode ctime mtime - size hash variant path');
    assert.equal(entry.type, 'HEADER');
    assert.equal(entry.version, '2');
  });

  it('parses a COMMENT line', () => {
    const entry = BackupLog.parse('# hello world');
    assert.equal(entry.type, 'COMMENT');
    assert.equal(entry.comment, 'hello world');
  });

  it('parses a SOURCE line with spaces in path', () => {
    const entry = BackupLog.parse('SOURCE C:\\My Documents\\project');
    assert.equal(entry.type, 'SOURCE');
    assert.equal(entry.root, 'C:\\My Documents\\project');
  });

  it('parses an F (file) entry', () => {
    const line = 'F 1000:1000:644 2024-01-01T00:00:00.000Z 2024-01-01T00:00:00.000Z - 42 abc123 0 "src/index.js"';
    const entry = BackupLog.parse(line);
    assert.equal(entry.type, 'F');
    assert.equal(entry.uid, 1000);
    assert.equal(entry.gid, 1000);
    assert.equal(entry.ctime, '2024-01-01T00:00:00.000Z');
    assert.equal(entry.mtime, '2024-01-01T00:00:00.000Z');
    assert.equal(entry.size, '42');
    assert.equal(entry.hash, 'abc123');
    assert.equal(entry.variant, '0');
    assert.equal(entry.path, 'src/index.js');
    assert.equal(entry.mode, '644');
  });

  it('parses a D (directory) entry', () => {
    const line = 'D 1000:1000:755 2024-01-01T00:00:00.000Z 2024-01-01T00:00:00.000Z - 0 - 0 "src"';
    const entry = BackupLog.parse(line);
    assert.equal(entry.type, 'D');
    assert.equal(entry.path, 'src');
  });

  it('parses a STATUS line with stats JSON', () => {
    const line = 'V2 STATUS OK {"files":10,"bytes":1024}';
    const entry = BackupLog.parse(line);
    assert.equal(entry.type, 'STATUS');
    assert.equal(entry.status, 'OK');
    assert.equal(entry.stats.files, 10);
    assert.equal(entry.stats.bytes, 1024);
  });

  it('returns UNKNOWN for unrecognised lines', () => {
    const entry = BackupLog.parse('garbage line here');
    assert.equal(entry.type, 'UNKNOWN');
  });

  it('parses a STATUS line without stats JSON', () => {
    const entry = BackupLog.parse('V2 STATUS OK');
    assert.equal(entry.type, 'STATUS');
    assert.equal(entry.status, 'OK');
    assert.equal(entry.stats, undefined);
  });

  it('returns CORRUPT for truncated STATUS stats JSON', () => {
    const line = 'V2 STATUS OK {"files":';
    const entry = BackupLog.parse(line);
    assert.equal(entry.type, 'CORRUPT');
    assert.equal(entry.line, line);
  });

  it('returns CORRUPT for truncated F or D entries', () => {
    const shortLine = 'F 1000:1000:644 2024-01-01T00:00:00.000Z';
    const badJsonLine = 'F 1000:1000:644 2024-01-01T00:00:00.000Z 2024-01-01T00:00:00.000Z - 42 abc123 0 "src/trunc';
    const nonStringPathLine = 'D 1000:1000:755 2024-01-01T00:00:00.000Z 2024-01-01T00:00:00.000Z - 0 - 0 123';
    assert.deepEqual(BackupLog.parse(shortLine), { type: 'CORRUPT', line: shortLine });
    assert.deepEqual(BackupLog.parse(badJsonLine), { type: 'CORRUPT', line: badJsonLine });
    assert.deepEqual(BackupLog.parse(nonStringPathLine), { type: 'CORRUPT', line: nonStringPathLine });
  });
});

// ---------------------------------------------------------------------------
// BackupLog.getLastBackup (truncated / incomplete logs)
// ---------------------------------------------------------------------------
describe('BackupLog.getLastBackup', () => {
  const fsp = require('fs').promises;
  const os = require('os');
  const path = require('path');

  it('skips a newer truncated backup without STATUS and returns the last complete backup', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ddb-log-test-'));
    try {
      const backupDir = path.join(root, 'backups');
      await fsp.mkdir(backupDir, { recursive: true });
      const olderTs = '20240801T120000000Z';
      const newerTs = '20240802T120000000Z';

      await fsp.writeFile(
        path.join(backupDir, `myset.${olderTs}`),
        [
          'V2 type mode ctime mtime - size hash variant path',
          'SOURCE /data',
          'F 1000:1000:644 2024-08-01T12:00:00.000Z 2024-08-01T12:00:00.000Z - 10 hash1 0 "ok.txt"',
          'V2 STATUS OK {"files":1,"bytes":10}',
        ].join('\n') + '\n'
      );
      await fsp.writeFile(
        path.join(backupDir, `myset.${newerTs}`),
        [
          'V2 type mode ctime mtime - size hash variant path',
          'SOURCE /data',
          'F 1000:1000:644 2024-08-02T12:00:00.000Z 2024-08-02T12:00:00.000Z - 20 hash2 0 "partial',
        ].join('\n')
      );

      const log = new BackupLog({ root, setname: 'myset' });
      const last = await log.getLastBackup();
      assert.equal(last.time.toISOString(), '2024-08-01T12:00:00.000Z');
      assert.ok(last.F[path.join('/data', 'ok.txt')]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it('does not throw when the only backup log is truncated and missing STATUS', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ddb-log-test-'));
    try {
      const backupDir = path.join(root, 'backups');
      await fsp.mkdir(backupDir, { recursive: true });
      const ts = '20240802T120000000Z';

      await fsp.writeFile(
        path.join(backupDir, `myset.${ts}`),
        [
          'V2 type mode ctime mtime - size hash variant path',
          'SOURCE /data',
          'F 1000:1000:644 2024-08-02T12:00:00.000Z 2024-08-02T12:00:00.000Z - 10 hash1 0 "good.txt"',
          'F 1000:1000:644 2024-08-02T12:00:00.000Z 2024-08-02T12:00:00.000Z - 20 hash2 0 "broken',
        ].join('\n')
      );

      const log = new BackupLog({ root, setname: 'myset' });
      const last = await log.getLastBackup();
      assert.ok(last.F[path.join('/data', 'good.txt')]);
      assert.equal(Object.keys(last.F).length, 1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// BackupLog.entryToString (round-trip with parse)
// ---------------------------------------------------------------------------
describe('BackupLog.entryToString', () => {
  it('round-trips an F entry through entryToString → parse', () => {
    const original = {
      type: 'F',
      uid: 1000,
      gid: 1000,
      mode: '644',
      ctime: new Date('2024-01-01T00:00:00.000Z'),
      mtime: new Date('2024-06-01T12:00:00.000Z'),
      size: 42,
      hash: 'aabbccddeeff0011',
      variant: '0',
      path: 'src/index.js',
    };
    const line = BackupLog.entryToString(original);
    const parsed = BackupLog.parse(line);
    assert.equal(parsed.type, 'F');
    assert.equal(parsed.path, original.path);
    assert.equal(parsed.hash, original.hash);
    assert.equal(parsed.size, String(original.size));
    assert.equal(parsed.mode, original.mode);
    assert.equal(parsed.ctime, original.ctime.toISOString());
    assert.equal(parsed.mtime, original.mtime.toISOString());
    assert.equal(parsed.uid, original.uid);
    assert.equal(parsed.gid, original.gid);
  });
});

// ---------------------------------------------------------------------------
// HashFileSystemV5 — pure key logic (no fs I/O)
// ---------------------------------------------------------------------------
describe('HashFileSystemV5 key logic', () => {
  // Construct with a fake root — no I/O in these tests
  const hfs = new HashFileSystemV5({ root: '/fake/root' });

  it('_hash2name splits first 4 hex chars into two folder levels', () => {
    const name = hfs._hash2name('aabbccddeeff');
    // Should be aa/bb/ccddeeff (platform sep may vary)
    const parts = name.split(/[/\\]/);
    assert.equal(parts[0], 'aa');
    assert.equal(parts[1], 'bb');
    assert.equal(parts[2], 'ccddeeff');
  });

  it('getKey returns expected path structure', () => {
    const key = hfs.getKey('aabbccddeeff001122', 0, '512');
    assert.ok(key.path.includes('aa'));
    assert.ok(key.path.endsWith('.512'));
    assert.equal(key.hash, 'aabbccddeeff001122');
    assert.equal(key.size, '512');
  });

  it('keyFromFile reconstructs the hash key from dir+filename', () => {
    const sep = require('path').sep;
    const rest = 'c'.repeat(60);
    const result = hfs.keyFromFile(`aa${sep}bb`, `${rest}.512`);
    assert.equal(result, `aabb${rest}.0.512`);
  });

  it('keyFromFile rejects files that are not well-formed blobs', () => {
    const sep = require('path').sep;
    assert.equal(hfs.keyFromFile(`aa${sep}bb`, 'stray.txt'), null);
    assert.equal(hfs.keyFromFile('', 'stray.txt'), null);
    assert.equal(hfs.keyFromFile(`aa${sep}bb`, `${'c'.repeat(60)}.512.ddb-partial-1`), null);
  });
});
