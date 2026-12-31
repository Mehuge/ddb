
const fs = require('./fs');
const path = require('path');

const VERSION = 2;

class BackupLog {
  constructor({ root, userid, setname }) {
    this.root = root;
    this.userid = userid||'';
    this.setname = setname;
  }

  static parseWhen(when = 'current') {
    switch(when) {
      case 'current': case 'running': return when;
    }
    return (when.toISOString ? when.toISOString() : when).replace(/[\-:\.]/g,'');
  }

  static ext2iso(ext) {
    return `${ext.substr(0,4)}-${ext.substr(4,2)}-${ext.substr(6,2)}`
          + `T${ext.substr(9,2)}:${ext.substr(11,2)}:${ext.substr(13,2)}`
          + `.${ext.substr(15)}`;
  }

  getLogName(when) {
    return path.join(this.root, 'backups', this.userid, `${this.setname}.${when}`);
  }

  async exists(when) {
    try {
      await fs.access(this.getLogName(when));
      return true;
    } catch(e) {
      // does not exist, return undefined
    }
  }

  async create(when, comment = null) {
    const dir = path.join(this.root, 'backups', this.userid);
    await fs.mkdirp(dir, 0o755);
    this.log = await fs.open(this.getLogName(when), 'w', 0o600);
    await this.log.appendFile(`V${VERSION} type mode ctime mtime - size hash variant path\n`);
    if (comment) await this.writeCommentEntry({ comment });
  }

  async writeCommentEntry({ comment }) {
    if (/[\r\n]/.test(comment)) {
      throw new Error('--comment must be a single line');
    }
    await this.log.appendFile(`# ${comment}\n`);
  }

  // The SOURCE line's root, as written after "SOURCE ". A plain
  // path stays plain, byte-identical to every index written
  // before this: only a root containing a newline or carriage
  // return -- which would break the line-based format -- is
  // written as a JSON string, the same quoting entry paths
  // already use. A root starting with a quote is quoted too, so
  // the parser's rule (leading quote means JSON) round-trips.
  // Backslashes alone do not trigger quoting, so Windows paths
  // stay plain. Blood ddb writes and reads the same encoding.
  static formatSourceRoot(root) {
    if (/[\n\r]/.test(root) || root.startsWith('"')) {
      return JSON.stringify(root);
    }
    return root;
  }

  static parseSourceRoot(text) {
    if (text.startsWith('"')) {
      try {
        const root = JSON.parse(text);
        if (typeof root == 'string') return root;
      } catch(e) {
        // not JSON after all: fall through to plain
      }
    }
    return text;
  }

  async writeSourceEntry({ root }) {
    await this.log.appendFile(`SOURCE ${BackupLog.formatSourceRoot(root)}\n`);
  }

  static entryToString({ type, mode, uid, gid, ctime, mtime, size, hash, variant, path }) {
    if (typeof mode != 'string') mode = mode.toString(8);
    if (typeof ctime != 'string') ctime = ctime.toISOString();
    if (typeof mtime != 'string') mtime = mtime.toISOString();
    if (typeof size != 'string') size = size|0;
    return `${type} ${uid}:${gid}:${mode} ${ctime} ${mtime} -`
      + ` ${size} ${hash} ${variant} ${JSON.stringify(path.replace(/\\/g,'/'))}`;
  }

  async writeEntry(entry) {
    switch(entry.type) {
      case 'SOURCE':
        await this.writeSourceEntry(entry);
        break;
      case 'COMMENT':
        await this.writeCommentEntry(entry);
        break;
      default:
        await this.log.appendFile(`${BackupLog.entryToString(entry)}\n`);
    }
  }

  async finish(status = 'OK') {
    try {
      await this.log.appendFile(`V${VERSION} STATUS ${status}\n`);
    } finally {
      await this.log.close();
    }
  }

  async getLinesFromLog(when) {
    const lines = [];
    return new Promise((resolve, reject) => {
      const readline = fs.readline(this.getLogName(BackupLog.parseWhen(when)));
      let failure;
      readline.on('line', line => {
        try {
          if (line = BackupLog.parse(line)) lines.push(line);
        } catch(e) {
          // readline.close() fires 'close' synchronously, so record
          // the failure and reject from the close handler.
          failure = e;
          readline.close();
        }
      });
      readline.on('error', reject);
      readline.on('close', () => failure ? reject(failure) : resolve(lines));
    });
  }

  getHashesFromInstanceLog(when, hashes) {
    return new Promise((resolve, reject) => {
      const readline = fs.readline(this.getLogName(BackupLog.parseWhen(when)));
      let failure;
      readline.on('line', line => {
        try {
          const entry = BackupLog.parse(line);
          if (entry.type == 'CORRUPT' || entry.type == 'UNKNOWN') {
            // The reference set cannot be trusted if part of an
            // index does not parse: clean/fsck must refuse rather
            // than delete or report against a half-read index.
            const err = new Error(`corrupt index line in ${this.setname}.${when}: ${line}`);
            err.code = 'ECORRUPT';
            throw err;
          }
          if (entry.type == 'F') {
            const key = `${entry.hash}.${entry.variant}.${entry.size}`;
            const hash = hashes[key] || { count: 0 };
            hash.count ++;
            hashes[key] = hash;
          }
        } catch(e) {
          failure = e;
          readline.close();
        }
      });
      readline.on('error', reject);
      readline.on('close', () => failure ? reject(failure) : resolve(hashes));
    });
  }

  buildBackupInfo(ts, log) {
    const F = {};
    const D = {};
    const H = {};
    const info = {
      time: new Date(BackupLog.ext2iso(ts)),
      F,
      D,
      H,
    };
    let source;
    let hasStatus = false;
    let hasCorrupt = false;
    log.forEach(entry => {
      switch(entry.type) {
        case 'STATUS':
          hasStatus = true;
          break;
        case 'CORRUPT':
          hasCorrupt = true;
          break;
        case 'SOURCE':
          source = path.join(entry.root);
          break;
        case 'F': case 'D':
          const { hash, size } = entry;
          info[entry.type][path.join(source, entry.path)] = {
            hash, size, source,
            mtime: new Date(entry.mtime),
            ctime: new Date(entry.ctime)
          };
          if (entry.type == 'F') {
            info.H[hash] = entry;
          }
          break;
      }
    });
    return { info, hasStatus, hasCorrupt };
  }

  async getLastBackup() {
    const dir = path.join(this.root, 'backups', this.userid || '');
    const prefix = `${this.setname}.`;
    const backups = [];
    try {
      for (const log of await fs.readdir(dir, { withFileTypes: true })) {
        if (log.isFile() && log.name[0] != '.') {
          if (log.name.startsWith(prefix)) {
            const ts = log.name.substr(prefix.length);
            switch(ts) {
              case 'running': case 'current':
                break;
              default:
                backups.push(ts);
            }
          }
        }
      }
    } catch(e) {
      console.log(e);
    }
    backups.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    let fallback;
    for (const ts of backups) {
      const log = await this.getLinesFromLog(ts);
      const { info, hasStatus, hasCorrupt } = this.buildBackupInfo(ts, log);
      if (hasStatus && !hasCorrupt) {
        return info;
      }
      if (!fallback && log.length > 0) {
        fallback = info;
      }
    }
    return fallback;
  }

  static parse(line) {
    const words = line.split(' ');
    switch(words[0]) {
    case '#': return { type: 'COMMENT', comment: line.substr(2) };
    case 'V1': case 'V2':
      switch(words[1]) {
        case 'STATUS': {
          const statsText = words.slice(3).join(' ').trim();
          let stats;
          if (statsText) {
            try {
              stats = JSON.parse(statsText);
            } catch(e) {
              return { type: 'CORRUPT', line: line };
            }
          }
          return { type: 'STATUS', status: words[2], stats };
        }
      }
      return { type: 'HEADER', version: words[0][1] };
    case 'SOURCE':
      return { type: 'SOURCE', root: BackupLog.parseSourceRoot(line.substr(words[0].length+1)) };
    case 'D': case 'F': {
      if (words.length < 9) {
        return { type: 'CORRUPT', line: line };
      }
      let parsedPath;
      try {
        parsedPath = JSON.parse(words.slice(8).join(' '));
      } catch(e) {
        return { type: 'CORRUPT', line: line };
      }
      if (typeof parsedPath != 'string') {
        return { type: 'CORRUPT', line: line };
      }
      const mode = words[1].split(':');
      if (mode.length == 1) {
        mode.unshift('');
        mode.unshift('');
      }
      return {
        type: words[0],
        uid: mode[0] && mode[0]|0,
        gid: mode[0] && mode[1]|0,
        mode: mode[2],
        ctime: words[2],
        mtime: words[3],
        size: words[0] == 'D' ? 0 : words[5],
        hash: words[6],
        variant: words[7],
        path: parsedPath,
      };
    }
    }
    return { type: 'UNKNOWN', line: line };
  }

  async complete(ts = new Date()) {
    const from = this.getLogName('running');
    const to = this.getLogName(BackupLog.parseWhen(ts));
    const current = this.getLogName('current');
    await fs.move(from, to)
    try {
      await fs.access(current);
      await fs.unlink(current);
    } catch(e) {
      if (e.code != 'ENOENT') throw e;
    }
    try {
      await fs.link(to, current);
    } catch(e) {
      if (e.code == "EISDIR" || e.code == "ENOTSUP") {
        // EISDIR: get this on FAT32 filesystem where links are not supported
        // so copy instead.
        // ENOTSUP: get this on a network share
        await fs.copy(to, current);
      } else {
        throw e;
      }
    }
  }
}

module.exports = BackupLog;
