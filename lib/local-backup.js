
const fs = require('./fs');
const path = require('path');
const BackupInstance = require('./backup-instance');
const BackupLog = require('./backup-log');
const BackupFileSystem = require('./backup-filesystem');
const Filter = require('./filter');
const { memtrack } = require('./debug');

const VERSION = 1;
class LocalBackup {

  constructor({ destination, fstype }) {
    if (!destination) throw new Error("Backup destination not supplied");
    this.destination = destination;
    this.filesystem = new BackupFileSystem(),
    this.fstype = fstype;
    this.configFile = path.join(this.destination, 'config.json');
    this.filesDb = path.join(this.destination, 'files.db');
    this.backups = path.join(this.destination, 'backups');
  }

  async initConfig() {
    this.config = { version: VERSION, fstype: this.fstype || 'hash-v5' };
    await this.saveConfig();
  }

  async saveConfig() {
    this.config.saved = new Date();
    await fs.writeFile(this.configFile, JSON.stringify(this.config, '  '));
  }

  async loadConfig() {
    this.config = JSON.parse(await fs.readFile(this.configFile));
  }

  async connect(create) {

    // if writing to the destination need to make sure it exists
    if (create) {
      try {
        const stats = await fs.stat(this.destination);
        if (!stats.isDirectory()) throw new Error('destination not a directory');
      } catch(e) {
        if (e.code == 'ENOENT') await fs.mkdirp(this.destination);
        else throw e;
      }

      // If directory is not initialised, initialise it
      await fs.mkdirp(this.filesDb);
      await fs.mkdirp(this.backups);

      // Create config if it doesn't exist
      try {
        await fs.access(this.configFile);
      } catch(e) {
        if (e.code == 'ENOENT') {
          this.initConfig();
        } else {
          throw e;
        }
      }
    }

    if (!this.config) {
      // load the config
      await this.loadConfig();
      if (!this.config) {
        throw new Error(`${this.destination} backup destination does not exist`);
      }
    }

    if (this.fstype && this.config.fstype != this.fstype) {
      throw new Error(
        `${this.destination} is fstype ${this.config.fstype} which does not match`
        + ` the requested fstype ${this.fstype}.\n`
        + `See --fs-type option.\n`
        + `Note: Backup server destinations must be hash-v4.`);
    }

    // tell the filesystem where it is
    await this.filesystem.setLocation(this.filesDb, this.config.fstype);
  }

  getConfig() {
    return this.config;
  }

  getPath() {
    return this.destination;
  }

  toString() {
    return "BackupDest: " + this.destination;
  }

  fs() {
    return this.filesystem;
  }

  async ora(options) {
    let ora;
    try {
      ora = (await import('ora')).default;
    } catch(e) {
      // ora not available, return a stub
      ora = function({ text, discardStdin }) {
        const ora = {
          text,
          start: () => ora,
          stop: () => ora,
          render: () => ora,
        };
        return ora;
      };
    }
    return ora(options);
  }

  async getLogs(setname = null, instance = null, userid = null, logs = []) {
    const dir = path.join(this.backups, userid || '');
    const files = await fs.readdir(dir, { withFileTypes: true });
    files.sort((a, b) => a.name.localeCompare(b.name));
    for (const log of files) {
      if (log.isFile() && log.name[0] != '.') {
        const ext = path.extname(log.name);
        if (!setname || setname == path.basename(log.name, ext)) {
          if (!instance || instance == ext.substr(1)) {
            log.userid = userid;
            logs.push(log);
          }
        }
      } else if (!userid && log.isDirectory()) {
        // if enumerating all logs in all user directories, then enumerate logs in this users
        // directory.
        await this.getLogs(setname, instance, log.name, logs);
      }
    }
    return logs;
  }

  async getAllActiveHashes(spinner) {
    const hashes = {};
    for (const log of await this.getLogs()) {
      const ext = path.extname(log.name);
      switch (ext) {
      case '.current': break;		// ignore, just a link to newest entry
      case '.running':
        throw new Error("can't when a backup is running");
        break;
      default:
        const name = path.basename(log.name, ext);
        const instance = new BackupInstance({ target: this, setname: name, userid: log.userid })
        await instance.getHashesFromInstanceLog(ext.substr(1), hashes);
        spinner && spinner.render()
        break;
      }
    }
    return hashes;
  }

  async _removeEntry(fn) {
    const l = this.filesDb.length;
    await fs.unlink(fn);
    fn = path.dirname(fn);
    do {
      try {
        await fs.rmdir(fn);
      } catch(e) {
        if (e.code == 'ENOTEMPTY') return;
        throw e;
      }
      fn = path.dirname(fn);
    } while (fn.length > l);
  }

  async _scanFs(root, callback, baseLen = -1) {
    const dir = await fs.readdir(root, { withFileTypes: true });
    if (baseLen == -1) baseLen = root.length + 1;
    for (let i = 0; i < dir.length; i++) {
      const entry = dir[i];
      if (entry.isDirectory()) {
        await this._scanFs(path.join(root, entry.name), callback, baseLen);
      } else if (entry.isFile()) {
        const key = this.filesystem.keyFromFile(root.substr(baseLen), entry.name);
        await callback(root, entry, key);
      }
    }
  }

  // Preview by default, delete only under --yes; --dry-run spells
  // the preview out for scripts, and the two together contradict.
  // Only well-formed orphaned blobs are removed: anything else in
  // files.db is reported KEEP and left alone.
  async clean({ dryRun, yes, log } = {}) {
    if (dryRun && yes) {
      throw new Error('--yes and --dry-run contradict each other');
    }
    const LOG = log || console.log;
    const hashes = await this.getAllActiveHashes();
    const stats = { cleaned: 0 };
    await this._scanFs(this.filesDb, async (root, entry, key) => {
      memtrack();
      if (!key) {
        LOG('KEEP ' + path.relative(this.filesDb, path.join(root, entry.name))
          + ' (not a well-formed blob; left alone)');
        return;
      }
      if (!(key in hashes)) {
        stats.cleaned ++;
        if (yes) {
          LOG('REMOVE ' + key);
          await this._removeEntry(path.join(root, entry.name));
        } else {
          LOG('WOULD REMOVE ' + key);
        }
      }
    });
    if (yes) {
      LOG(`Cleaned ${stats.cleaned} orphaned hashes`);
    } else {
      LOG(`Dry run: ${stats.cleaned} orphaned hashes would be removed. Re-run with --yes to delete.`);
    }
    return stats;
  }

  async getStats(setname, userid, when) {
    const instance = new BackupInstance({ target: this, userid, setname });
    const lines = await instance.getLinesFromInstanceLog(when);
    return lines.pop().stats;
  }

  async getFiles(setname, when, userid) {
    const instance = new BackupInstance({ target: this, setname, userid });
    return await instance.getLinesFromInstanceLog(when);
  }

  async listFiles(setname, when, userid, filter, sources, log) {
    function LOG(s) {
      (log||console.log)(s);
    }
    const instance = new BackupInstance({ target: this, setname, userid });
    const search = new Filter({ filters: filter.filters });
    for (const entry of await instance.getLinesFromInstanceLog(when)) {
      if (sources) {
        if (entry.type == 'SOURCE') {
          LOG(`${entry.root}`);
        }
      } else {
        switch(entry.type) {
        case 'F':
          if (!search.ignores(entry.path)) {
            LOG(`${entry.mtime} ${entry.uid||'-'}:${entry.gid||'-'} ${entry.mode} ${entry.size.padStart(10)} ${entry.path}`);
          }
          break;
        }
      }
    }
  }

  async listWhen(opts, when) {
    const { log, filter, sources, since } = opts;
    let { setname, userid } = opts;
    function LOG(s) {
      (log||console.log)(s);
    }
    for await (const index of await this.getLogs(setname, when == 'current' && when, userid)) {
      let ext = path.extname(index.name);
      const name = index.name.substr(0, index.name.length - ext.length);
      if (name != setname) {
        LOG(`${index.userid ? `User ID: ${index.userid} ` : ''}Backup Set: ${name}`);
        setname = name;
      }
      ext = ext.substr(1);
      if (when == 'current') {
        if (ext == when) {
          await this.listFiles(name, when, index.userid, filter, sources, log);
        }
      } else {
        switch(ext) {
        case 'running': case 'current':
          break;
        default:
          const instance = new Date(`${BackupLog.ext2iso(ext)}`);
          if (when) {
            if (when.getTime() == instance.getTime()) {
              await this.listFiles(name, ext, index.userid, filter, sources, log);
            }
          } else {
            if (!since || instance.getTime() >= since.getTime()) {
              const stats = await this.getStats(name, index.userid, ext);
              LOG(`${instance.toISOString()} ${stats.files} files ${((stats.bytes*100/1024/1024)|0)/100} MB took ${stats.took/1000} seconds`);
              if (sources) {
                await this.listFiles(name, ext, index.userid, filter, sources, log);
              }
            }
          }
          break;
        }
      }
    }
  }

  async list(opts) {
    let { when } = opts;
    switch (when) {
      case 'current':
      case undefined: case null:
        await this.listWhen(opts, when);
        break;
      default:
        if (when.match(/^[0-9]{8}T[0-9]{9}Z$/)) {
          when = BackupLog.ext2iso(when);
        }
        await this.listWhen(opts, new Date(when));
        break;
    }
  }

  async backup({ backupset, comment }) {
    const target = this;
    const instance = new BackupInstance({ target, setname: backupset.setname })
    await instance.createNewInstance({ comment });
    return await backupset.backupTo(instance);
  }

  async cat({ setname, when, userid }, args) {
    const instance = new BackupInstance({ target: this, setname: setname || 'default', userid });
    await instance.cat({ when: when || 'current' }, args);
  }

  async verify({ setname, when, userid, compare, compareWith, verbose, log }) {
    const LOG = log || console.log;
    if (setname) {
      const instance = new BackupInstance({ target: this, setname, userid });
      const result = await instance.verify(
        { setname, when: when || 'current', compare, compareWith, verbose, log });
      if (result.bad) throw new Error(`verify failed: ${result.bad} bad files`);
      return result;
    }
    if (when) {
      // --when alone verifies every set's matching instance; it is
      // never silently ignored in favour of a whole-store fsck.
      const stamp = when == 'current' ? 'current' : BackupLog.parseWhen(when);
      const matching = [];
      for (const index of await this.getLogs(null, stamp, userid)) {
        const ext = path.extname(index.name);
        matching.push({
          setname: path.basename(index.name, ext),
          userid: index.userid,
          when: stamp,
        });
      }
      if (!matching.length) {
        throw new Error(`no backup instance matches --when ${when} in ${this.destination}`);
      }
      let bad = 0;
      for (const match of matching) {
        if (matching.length > 1) {
          LOG(`Backup Set: ${match.userid ? match.userid + '/' : ''}${match.setname} (${match.when})`);
        }
        const instance = new BackupInstance(
          { target: this, setname: match.setname, userid: match.userid });
        const result = await instance.verify(
          { when: match.when, compare, compareWith, verbose, log });
        bad += result.bad;
      }
      if (bad) throw new Error(`verify failed: ${bad} bad files`);
      return { bad };
    }
    return await this.fsck({ verbose });
  }

  async complete({ backupset }) {
    return await backupset.complete();
  }

  async restore(opts) {
    const { setname, userid } = opts;
    const target = this;
    const instance = new BackupInstance({ target, setname, userid })
    return await instance.restore(opts);
  }

  async fsck({ verbose }) {
    const stats = {
      total: 0,
      verified: 0,
      damaged: 0,
      orphaned: 0,
      missing: 0,
    }
    memtrack();
    const spinner = await this.ora({ text: 'loading hashes ...', discardStdin: true });
    spinner.start();
    let hashes;
    try {
      hashes = await this.getAllActiveHashes(spinner);
    } catch(e) {
      spinner.stop();
      throw e;
    }
    spinner.text = 'scanning fs...';
    await this._scanFs(this.filesDb, async (root, entry, key) => {
      stats.total ++;
      if (!key) {
        spinner.stop();
        console.log('KEEP ' + path.relative(this.filesDb, path.join(root, entry.name))
          + ' (not a well-formed blob; left alone)');
        spinner.start();
      } else {
        spinner.render();
        if (!(key in hashes)) {
          spinner.stop();
          console.log('ORPHANED ' + key);
          stats.orphaned ++;
          spinner.start();
        } else {
          hashes[key].seen = true;
          const parts = key.split('.');
          try {
            await this.filesystem.verify(parts[2], parts[0], parts[1]);
            memtrack();
            stats.verified ++;
            if (verbose) {
              spinner.stop();
              console.log('OK ' + key);
              spinner.start();
            }
          } catch(e) {
            stats.damaged ++;
            spinner.stop();
            console.error('ERROR ' + key, e.code, e.message);
            spinner.start();
          }
        }
      }
    });
    spinner.stop();
    Object.keys(hashes).filter(key => !hashes[key].seen).forEach(key => {
      console.error('MISSING ' + key);
      stats.missing ++;
    });
    console.log(
      'Total', stats.total,
      'Verified', stats.verified,
      'Orphaned', stats.orphaned,
      'Damaged', stats.damaged,
      'Missing', stats.missing
    );
    memtrack();
    if (stats.damaged || stats.missing) {
      throw new Error(
        `fsck failed: ${stats.damaged} damaged, ${stats.missing} missing`);
    }
    return stats;
  }

  // Preview by default, remove only under --yes (no per-entry
  // prompt: the preview is the check). Selection: no --when is
  // every timestamped instance, --when current is the newest
  // timestamped instance per set (current is then refreshed from
  // it), --when STAMP is that instance in every set. Everything is
  // planned before anything is written, so a corrupt index or a
  // pattern matching nothing refuses the whole rm.
  async rm({ setname, when, userid, verbose, dryRun, yes, log }, args) {
    if (dryRun && yes) {
      throw new Error('--yes and --dry-run contradict each other');
    }
    if (!args || !args.length) {
      throw new Error('rm needs at least one path pattern');
    }
    const LOG = log || console.log;
    // Filter patterns are globs, not regexes: whole-component
    // matching already stops `README.md` matching `README.md.bak`.
    // The trailing-slash form selects a folder's contents.
    const search = new Filter({ filters: [
      "-**",
      ...args.map(arg => `+${arg}`),
      ...args.map(arg => `+${arg}/`)
    ]});
    if (when == 'all') when = null;
    const stamp = when && when != 'current' ? BackupLog.parseWhen(when) : when;

    const allLogs = await this.getLogs(setname, null, userid);
    if (allLogs.some(index => path.extname(index.name) == '.running')) {
      throw new Error("can't rm while a backup is running");
    }
    const timestamped = allLogs.filter(index => {
      const ext = path.extname(index.name);
      return ext != '.current' && ext != '.running';
    });
    let selected;
    if (!stamp) {
      selected = timestamped;
    } else if (stamp == 'current') {
      const newestBySet = {};
      for (const index of timestamped) {
        const ext = path.extname(index.name);
        const name = path.basename(index.name, ext);
        const key = `${index.userid || ''}/${name}`;
        if (!newestBySet[key]
            || ext > path.extname(newestBySet[key].name)) {
          newestBySet[key] = index;
        }
      }
      selected = Object.values(newestBySet);
    } else {
      selected = timestamped.filter(
        index => path.extname(index.name) == '.' + stamp);
    }
    if (!selected.length) {
      throw new Error(`no backup instance matches in ${this.destination}`);
    }

    // Plan first: read every selected index and work out removals
    // before writing anything.
    const plans = [];
    let totalRemoved = 0;
    for (const index of selected) {
      const ext = path.extname(index.name);
      const instanceWhen = ext.substr(1);
      const instanceSetname = path.basename(index.name, ext);
      const entries = await this.getFiles(instanceSetname, instanceWhen, index.userid);
      const corrupt = entries.find(
        entry => entry.type == 'CORRUPT' || entry.type == 'UNKNOWN');
      if (corrupt) {
        throw new Error(
          `corrupt index line in ${instanceSetname}.${instanceWhen}: ${corrupt.line}`);
      }
      const remove = {};
      for (const entry of entries) {
        if ((entry.type == 'F' || entry.type == 'D')
            && entry.path && !search.ignores(entry.path)) {
          remove[entry.path] = true;
          totalRemoved ++;
          LOG(`${yes ? 'REMOVE' : 'WOULD REMOVE'} ${instanceSetname}.${instanceWhen} `
            + `${entry.hash}.${entry.variant}.${entry.size} ${entry.path}`);
        }
      }
      plans.push({ index, instanceSetname, instanceWhen, entries, remove });
    }
    if (!totalRemoved) {
      throw new Error(`no entries match ${args.join(' ')}`);
    }
    if (!yes) {
      LOG(`Dry run: ${totalRemoved} entries would be removed from ${plans.length} instances. `
        + 'Re-run with --yes to remove. Blobs are left for clean.');
      return { removed: totalRemoved, preview: true };
    }

    for (const plan of plans) {
      if (!Object.keys(plan.remove).length) continue;
      const filtered = plan.entries.filter(
        entry => !((entry.type == 'F' || entry.type == 'D') && plan.remove[entry.path]));
      const logFile = new BackupLog(
        { root: this.getPath(), userid: plan.index.userid, setname: plan.instanceSetname });
      const updatedWhen = 'updated-' + plan.instanceWhen;
      await logFile.create(updatedWhen);
      let fileCount = 0;
      let folderCount = 0;
      let bytes = 0;
      for (const entry of filtered) {
        switch(entry.type) {
          case 'HEADER':
            break;
          case 'STATUS':
            entry.stats = entry.stats || {};
            entry.stats.files = fileCount;
            entry.stats.folders = folderCount;
            entry.stats.bytes = bytes;
            await logFile.finish(entry.status + " " + JSON.stringify(entry.stats));
            break;
          case 'F':
            fileCount ++;
            bytes += parseInt(entry.size);
            await logFile.writeEntry(entry);
            break;
          case 'D':
            folderCount ++;
            await logFile.writeEntry(entry);
            break;
          default:
            await logFile.writeEntry(entry);
            break;
        }
      }
      const originalLogName = logFile.getLogName(plan.instanceWhen);
      const updatedLogName = logFile.getLogName(updatedWhen);
      const stat = await fs.stat(originalLogName);
      await fs.chmod(updatedLogName, stat.mode);
      // Index mtime is its instance timestamp, so ls by date sorts
      // in backup order.
      const stampDate = new Date(BackupLog.ext2iso(plan.instanceWhen));
      await fs.utimes(updatedLogName, stampDate, stampDate);
      await fs.move(updatedLogName, originalLogName);
      await this._refreshCurrentIfNewest(plan);
    }
    return { removed: totalRemoved, preview: false };
  }

  async _refreshCurrentIfNewest(plan) {
    const logs = await this.getLogs(plan.instanceSetname, null, plan.index.userid);
    const stamps = logs
      .map(index => path.extname(index.name).substr(1))
      .filter(ext => ext != 'current' && ext != 'running')
      .sort();
    if (stamps[stamps.length - 1] != plan.instanceWhen) return;
    const logFile = new BackupLog(
      { root: this.getPath(), userid: plan.index.userid, setname: plan.instanceSetname });
    const currentName = logFile.getLogName('current');
    const instanceName = logFile.getLogName(plan.instanceWhen);
    try {
      await fs.unlink(currentName);
    } catch(e) {
      if (e.code != 'ENOENT') throw e;
    }
    try {
      await fs.link(instanceName, currentName);
    } catch(e) {
      if (e.code == 'EISDIR' || e.code == 'ENOTSUP' || e.code == 'EPERM') {
        await fs.copy(instanceName, currentName);
        const stampDate = new Date(BackupLog.ext2iso(plan.instanceWhen));
        await fs.utimes(currentName, stampDate, stampDate);
      } else {
        throw e;
      }
    }
  }

  destroy() {
  }
};

module.exports = LocalBackup;
