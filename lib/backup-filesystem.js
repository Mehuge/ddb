
const fs = require('./fs');

class BackupFileSystem {

  constructor({ fast }) {
    this.root = null;
    this.fast = fast;
    this._cache = {};
  }

  async setLocation(root, fstype = 'hash-v5') {
    this.root = root;
    switch(fstype) {
      case 'hash-v5':     /* simpler folder structure, compressed */
        this.hfs = new (require('./hash-filesystem-v5'))({ root });
        this.fstype = fstype;
        break;
      case 'hash-v4':     /* like v3 but compressed */
        this.hfs = new (require('./hash-filesystem-v4'))({ root });
        this.fstype = fstype;
        break;
      case 'hash-v3':
        this.hfs = new (require('./hash-filesystem-v3'))({ root });
        this.fstype = fstype;
        break;
      case 'hash-v2':			/* deprecated */
      case 'hash-v1':			/* deprecated */
        throw new Error('hash filesystem type no longer supported');
        break;
      default:
        throw new Error('unknown hash filesystem type');
    }
  }

  getLocation() {
    return this.root;
  }

  async put(file, size, hash, options = { variant: 0 }) {
    let stored = false;
    size = ''+size;
    const hfs = this.hfs;
    const key = hfs.getKey(hash, options.variant, size);
    const cached = this.fast && this._cache && this._cache[key.hash];
    const exists = cached || await hfs.exists(key);
    if (exists && typeof file == 'string' && !cached) {
      // A blob already sits under this hash: trust it only if its
      // content still inflates to that hash. A corrupt or truncated
      // blob is rewritten from the source file (self-healing);
      // --fast with a cache hit skips the check, as before.
      let existingIsGood = false;
      try {
        existingIsGood = await hfs.hashKey(key) == hash;
      } catch(e) {
        if (e.code != 'ECORRUPT' && e.code != 'ENOENT') throw e;
      }
      if (!existingIsGood) {
        await hfs.store(file, key, options.isAlreadyCompressed);
        stored = true;
      }
    } else if (!exists || typeof file != 'string') {
      // New blob, or an upload stream from a client: store()
      // writes a temporary, verifies it inflates to this hash and
      // size, and renames it into place, so a corrupt or aborted
      // upload never poisons the hash.
      await hfs.store(file, key, options.isAlreadyCompressed);
      stored = true;
    }
    if (this._cache) this._cache[key.hash] = true;
    return { variant: options.variant, stored };
  }

  async verify(size, hash, variant, compareWith) {
    const hfs = this.hfs;
    const key = hfs.getKey(hash, variant, size);
    const exists = await hfs.exists(key);
    if (!exists) {
      const err = new Error('entry not found');
      err.code = 'ENOENT';
      throw err;
    }
    const hash2 = await hfs.hashKey(key);
    if (hash2 != hash) {
      const err = new Error(`files.db entry corrupt for ${key.name}.${size}`);
      err.code = 'ECORRUPT';
      throw err;
    }
    if (compareWith) await hfs.compare(key, compareWith);
  }

  async hashFile(file) {
    return await this.hfs.hashFile(file);
  }

  async restore(size, hash, variant, copyTo, asCompressedStream) {
    await this.hfs.restore(this.hfs.getKey(hash, variant, size), copyTo, asCompressedStream);
  }

  async exists(size, hash, variant) {
    const key = await this.hfs.getKey(hash, variant, size);
    return await this.hfs.exists(key);
  }

  async has(size, hash, variant) {
    // "Has" means has a *good* copy: a corrupt blob under the hash
    // reports missing so the client re-uploads and heals it.
    const key = await this.hfs.getKey(hash, variant, size);
    if (!await this.hfs.exists(key)) return false;
    try {
      return await this.hfs.hashKey(key) == hash;
    } catch(e) {
      if (e.code == 'ECORRUPT' || e.code == 'ENOENT') return false;
      throw e;
    }
  }

  keyFromFile(dir, name) {
    return this.hfs.keyFromFile(dir, name);
  }

  async get(hash) {
    // get a file from the backup stor
  }

  async cat(entry, destination) {
    const key = this.hfs.getKey(entry.hash, entry.variant, entry.size);
    await this.hfs.cat(key, destination);
  }
}

module.exports = BackupFileSystem;
