
const BackupLog = require('./backup-log');
const BackupFileSystem = require('./backup-filesystem');
const path = require('path');
const fs = require('./fs');
const Readable = require('stream').Readable;
const Filter = require('./filter');
const { memtrack } = require('./debug');

/*
 * A backup instance represents a single run of a backup and is associated with the instance
 * log file in ./backups/ in the backup target.
 */

class BackupInstance {
  constructor({ target, setname, userid }) {
    this.target = target;
    this.setname = setname;   // the backup set name
    this.userid = userid;
  }

  getBackupLog() {
    return new BackupLog({ root: this.target.getPath(), userid: this.userid, setname: this.setname });
  }

  async createNewInstance({ comment }) {
    this._log = this.getBackupLog();
    await this._log.create('running', comment);
  }

  async complete(ts) {
    await this._log.complete(ts);
  }

  log() {
    if (!this._log) {
      this._log = this.getBackupLog();
    }
    return this._log;
  }

  async exists(when) {
    return await this.log().exists(when);
  }

  async verify({ when, log, verbose, compare, compareWith }) {
    const bfs = this.target.fs();
    const lines = await this.log().getLinesFromLog(when || 'current');
    function LOG(s) {
      (log || console.log)(s);
    }
    let root;
    let okCount = 0;
    let badCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const entry = lines[i];
      switch (entry.type) {
      case 'SOURCE':
        if (verbose) LOG(`SOURCE ${entry.root}`);
        root = entry.root;
        break;
      case 'F':
        try {
          const compareWithFile = compare ? path.join(compareWith || root, entry.path) : null;
          await bfs.verify(entry.size, entry.hash, entry.variant, compareWithFile);
          memtrack();
          okCount ++;
          if (verbose) LOG(`OK ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
        } catch(e) {
          badCount ++;
          if (e.code == 'ECORRUPT') {
            LOG(`CORRUPT ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
          } else if (e.code == 'ENOCOMPARE') {
            LOG(`CHANGED ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
          } else if (e.code == 'ENOENT' && e.missing == 'original') {
            LOG(`DELETED ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
          } else if (e.code == 'ENOENT') {
            LOG(`MISSING ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
          } else {
            LOG(`ERROR ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
            LOG(e);
          }
        }
        break;
      }
    }
    LOG(`Verified ${okCount} files, ${badCount} bad.`);
    return { ok: okCount, bad: badCount };
  }

  async cat({ when }, args) {
    const lines = await this.log().getLinesFromLog(when || 'current');
    // Sequentially, in argument order: concurrent pipes interleave.
    for (const file of args) {
      const entry = lines.find(l => (l.type == 'F' || l.type == 'D') && l.path == file);
      if (!entry) {
        throw new Error(`${file} is not in backup ${this.setname}.${when || 'current'}`);
      }
      if (entry.type != 'F') {
        throw new Error(`${file} is not a file in backup ${this.setname}.${when || 'current'}`);
      }
      try {
        await this.target.fs().cat(entry);
      } catch(e) {
        if (e.code == 'ENOENT') {
          console.error(`MISSING ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
          throw new Error(`missing blob for ${file}`);
        }
        if (e.code == 'ECORRUPT') {
          console.error(`CORRUPT ${entry.hash} ${entry.variant} ${entry.size} ${entry.path}`);
          throw new Error(`corrupt blob for ${file}: ${e.message}`);
        }
        throw e;
      }
    }
  }

  async getLinesFromInstanceLog(when) {
    return await this.log().getLinesFromLog(when);
  }

  async getHashesFromInstanceLog(when, hashes) {
    return await this.log().getHashesFromInstanceLog(when, hashes);
  }

  async restore({ when, filter, sources, output, verbose }, remoteRestore) {
    // restore requires that we:-
    // specify a backup set
    // specify an instance (support for woolyer slection to come later --after <date> sort of thing)
    // specify a source path (or not, to mean all)
    const lines = await this.log().getLinesFromLog(when);
    const search = new Filter({ filters: filter.filters });
    const from = this.target.fs();
    const directories = [];
    let root;
    for (let i = 0; i < lines.length; i++) {
      const entry = lines[i];
      switch(entry.type) {
        case 'HEADER': case 'STATUS': case 'COMMENT': case 'CORRUPT': case 'UNKNOWN':
          break;
        case 'SOURCE':
          root = entry.root;
          if (remoteRestore) await remoteRestore({ type: 'SOURCE', root });
          if (sources) {
            console.log('TODO: what are we supposed to do here?');
            console.dir(sources);
            // find this source in sources, and create filter if found
            // TODO:
            // sourceFilter = new Filter({ excludes: this.exclude, includes: this.include });
          }
          break;
        default:
          if (!remoteRestore && !root) throw new Error('missing root (corrupt instance?) use --output to override');
          if (!search.ignores(entry.path)) {
            if (remoteRestore) {
              await remoteRestore(entry);
            } else {
              let doRestore = true;
              const file = path.join((output || root), entry.path);
              switch(entry.type) {
              case 'F':
                try {
                  const stat = await fs.stat(file);   // will fail with ENOENT if missing
                  const localHash = await this.target.fs().hashFile(file);
                  if (localHash == entry.hash && stat.size == entry.size) {
                    await fs.chstat(file, Object.assign({}, entry, {
                      mode: parseInt(entry.mode,8),
                      mtime: new Date(entry.mtime),
                      atime: new Date()
                    }), stat);
                    console.log(`${file} not changed`);
                    doRestore = false;
                  }
                } catch(e) {
                  if (e.code == 'EPERM') {
                    console.error(e.message);
                    doRestore = false;
                  } else {
                    if (e.code != 'ENOENT') throw e;
                  }
                }
                break;
              }
              if (entry.type == 'D') directories.push({ entry, file });
              if (doRestore) {
                try {
                  await BackupInstance.restoreEntry({ from, entry, to: file, verbose });
                } catch(e) {
                  console.error('ERROR:', file, e.message, JSON.stringify(entry));
                }
              }
            }
          }
          break;
      }
    }
    await BackupInstance.applyDirectoryStats(directories);
  }

  // Directory mode, ownership and mtime are applied after all the
  // children are restored, deepest first: creating files inside a
  // directory changes its mtime, and a read-only directory mode
  // applied early would block restoring its contents.
  static async applyDirectoryStats(directories) {
    const deepestFirst = [...directories].sort(
      (a, b) => b.file.split(path.sep).length - a.file.split(path.sep).length);
    for (const { entry, file } of deepestFirst) {
      try {
        await fs.chstat(file, Object.assign({}, entry, {
          mode: (parseInt(entry.mode, 8) & 0o7777) | 0o100,
          mtime: new Date(entry.mtime),
          atime: new Date(),
        }));
      } catch(e) {
        console.error(`error: could not set mode/mtime on ${file}: ${e.message}`);
      }
    }
  }

  static async createPath(path, mode = 0o755) {
    try {
      await fs.access(path, fs.W_OK);   // path exists and is writable, nothing to do other than set the mode
      await fs.chmod(path, mode);
    } catch(e) {
      await fs.mkdirp(path, mode);
    }
  }

  static async restoreEntry({ from, entry, to, verbose, isCompressedStream }) {
    memtrack();
    switch(entry.type) {
      case 'D':
        // re-create directory
        if (verbose) console.log(to);
        await fs.mkdirp(to, 0o755);   // final mode/mtime applied by applyDirectoryStats
        break;
      case 'F':
        // re-create file (and path to file if necessary)
        if (verbose) console.log(to);
        await this.createPath(path.dirname(to), 0o755);
        if (from instanceof BackupFileSystem) {
          await from.restore(entry.size, entry.hash, entry.variant, to);
        } else if (from instanceof Readable && from.readable || typeof from == 'string') {
          // restore from stream or file (latter not actually used anywhere)
          if (isCompressedStream) {
            await fs.unzip(from, to);
          } else {
            await fs.copy(from, to);
          }
        } else {
          throw new Error('restoreEntry from is not a supported type');
        }
        try {
          await fs.chstat(to, Object.assign({}, entry, {
            mode: parseInt(entry.mode,8),
            mtime: new Date(entry.mtime),
            atime: new Date(),
          }));
        } catch(e) {
          if (e.code != 'EPERM') throw e;
          console.error(e.message);
        }
      break;
    }
  }

  async put(file, size, hash) {
    const bfs = this.target.fs();
    return await bfs.put(file, size, hash);
  }

  async hasBlob(size, hash, variant) {
    return await this.target.fs().exists(size, hash, variant);
  }
}

module.exports = BackupInstance;
