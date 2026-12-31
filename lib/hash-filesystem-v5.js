const fs = require('./fs');
const FS = require('fs').constants;
const path = require('path');
const crc = require('crc');

const HASH_OPTS = { hash: 'sha256', encoding: 'hex' };

class HashFileSystemV5 {
  constructor({ root }) {
    this.root = root;
  }
  // V5 we just use first part of hash for sub-folders, and hash is rest of hash.
  // ie. aabbccddeeff... becomes aa/bb/ccddeeff...
  // we also don't use a variant
  _hash2name(hash) {
    const name = path.join(hash.substr(0,2), hash.substr(2,2));
    return path.join(name, hash.substr(4));
  }

  getKey(hash, variant /* deprecated */, size) {
    const name = this._hash2name(hash);
    return { hash, variant, size, name, path: path.join(this.root, `${name}.${size}`) };
  }

  async exists(key) {
    try {
      await fs.access(key.path);
      return true;
    } catch(e) {
      if (e.code == 'ENOENT') return false;
      throw e;
    }
  }

  // isAlreadyCompressed means the file arrives already compressed:
  // the server receives it from the client over the network, the
  // client compressed it before sending. Either way the blob is
  // written to a temporary name, checked to inflate to exactly the
  // hash and size its name claims, and only then renamed into
  // place -- an aborted backup or upload can never leave a
  // truncated blob under a good hash, and a corrupt upload is
  // refused rather than stored.
  async store(file, key, isAlreadyCompressed) {
    await fs.mkdirp(path.join(this.root, path.dirname(key.name)), 0o700);
    const partialPath = `${key.path}.ddb-partial-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      if (isAlreadyCompressed) {
        await fs.copy(file, partialPath);
      } else {
        await fs.zip(file, partialPath);
      }
      const inflated = await fs.inflateBlob(partialPath, null);
      if (inflated.hash != key.hash || inflated.size != key.size) {
        const err = new Error(
          `blob content does not match its hash: expected ${key.hash} (${key.size} bytes), `
          + `got ${inflated.hash} (${inflated.size} bytes)`);
        err.code = 'ECORRUPT';
        throw err;
      }
      await fs.move(partialPath, key.path);
    } catch(e) {
      try { await fs.unlink(partialPath); } catch(ignored) {}
      throw e;
    }
  }

  async cat(key, destination = process.stdout) {
    const inflated = await fs.inflateBlob(key.path, destination);
    if (inflated.hash != key.hash || inflated.size != key.size) {
      const err = new Error(
        `blob content does not match its hash: expected ${key.hash}, got ${inflated.hash}`);
      err.code = 'ECORRUPT';
      throw err;
    }
  }

  // asCompressedStream means, we want to restore the file as a compressed 
  // stream, without unzipping it. This is the case when the client wants to
  // receive the file over the network, and it will unzip it on its side.
  async restore(key, file, asCompressedStream = false) {
    if (asCompressedStream) {
      await fs.copy(key.path, file);
    } else {
      const hash = await fs.unzip(key.path, file);
      if (hash !== key.hash) {
        await fs.unlink(file);
        const err = new Error(`corrupt backup entry ${key.path}. Hash mismatch, expected ${key.hash}, got ${hash}`);
        err.code = 'ECORRUPT';
        throw err;
      }
    }
  }

  async compare(key, file) {
    await fs.compareZipWith(key.path, file);
  }

  async hashKey(key) {
    return await fs.hashZip(key.path, HASH_OPTS);
  }

  static async hashFile(file) {
    return await fs.hash(file, HASH_OPTS);
  }

  async hashFile(file) {
    return await HashFileSystemV5.hashFile(file);
  }

  keyFromFile(dir, name) {
    // Only a well-formed blob path aa/bb/<60 hex>.<size> has a key;
    // anything else (stray files, leftover partials) returns null
    // so clean/fsck report it and leave it alone.
    const parts = dir.split(path.sep);
    if (parts.length != 2) return null;
    const match = name.match(/^([0-9a-f]{60})\.([0-9]+)$/);
    if (!match || !/^[0-9a-f]{2}$/.test(parts[0]) || !/^[0-9a-f]{2}$/.test(parts[1])) {
      return null;
    }
    // index files still have variant in the hash
    return parts[0] + parts[1] + match[1] + ".0." + match[2];
  }

}

module.exports = HashFileSystemV5;
