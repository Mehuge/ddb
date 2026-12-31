const fs = require('fs').promises;
const FS = require('fs').constants;
const path = require('path');
const zlib = require('zlib');
const hashFile = require('./hash-file');
const { createReadStream, createWriteStream } = require('fs');
const pump = require('pump');
const crypto = require('crypto');
const crc = require('crc');
const { Transform, Writable } = require('stream');
const pipeline = require('util').promisify(require('stream').pipeline);

async function stat(fn) {
  return await fs.stat(fn);
}

async function mkdir(fn, mode) {
  await fs.mkdir(fn, mode);
}

async function rmdir(fn) {
  await fs.rmdir(fn);
}

async function mkdirp(fn, mode) {
  const parts = fn.split(path.sep);
  while (parts.length) {
    try {
      await fs.access(parts.join(path.sep), FS.W_OK);
      break;
    } catch(e) {
      if (e.code != 'ENOENT') throw e;
    }
    parts.pop();
  }
  const start = parts.length;
  const add = fn.split(path.sep);
  for (let i = start; i < add.length; i++) {
    parts.push(add[i]);
    await mkdir(parts.join(path.sep), mode);
  }
}

async function writeFile(fn, data, options = {}) {
  await fs.writeFile(fn, data, options);
}

async function open(fn, flags, mode) {
  return await fs.open(fn, flags, mode);
}

async function readFile(fn) {
  try {
    return await fs.readFile(fn);
  } catch(e) {
    if (e.code == 'ENOENT') return null;
    throw e;
  }
}

async function readdir(path, options) {
  return await fs.readdir(path, options);
}

async function access(path, access = FS.R_OK) {
  return await fs.access(path, access);
}

function copy(from, to, options = {}) {
  return new Promise((resolve, reject) => {
    const reader = typeof from == 'string' ? createReadStream(from) : from;
    const writer = typeof to == 'string' ? createWriteStream(to, Object.assign({ mode: 0o600 }, options)) : to;
    const { stream: hasher, hash: hashPromise } = hashFile.createHashPassThrough({ hash: 'sha256', encoding: 'hex' });
    pump(reader, hasher, writer, async (err) => {
      if (err) return reject(err);
      resolve(await hashPromise);
    });
  });
}

async function move(from, to, flags) {
  return await fs.rename(from, to);
}

async function move(from, to) {
  return await fs.rename(from, to);
}

async function link(from, to) {
  return await fs.link(from, to);
}

async function unlink(fn) {
  return await fs.unlink(fn);
}

async function chmod(fn, mode) {
  return await fs.chmod(fn, mode);
}

async function utimes(fn, atime, mtime) {
  return await fs.utimes(fn, atime, mtime);
}

async function chown(fn, uid, gid) {
  return await fs.chown(fn, uid, gid);
}

async function chstat(fn, stat, old) {
  // Ownership first: chown clears setuid/setgid bits, so mode must
  // be applied after it or a setuid file loses its bit.
  if (!old || (stat.uid != old.uid || stat.gid != old.gid)) {
    if (stat.uid != '' && stat.uid != null && stat.gid != '' && stat.gid != null) {
      await fs.chown(fn, stat.uid, stat.gid);
    }
  }
  if (!old || (stat.mode != old.mode)) await fs.chmod(fn, stat.mode);
  if (!old || stat.mtime != old.mtime) await fs.utimes(fn, new Date(), stat.mtime);
}

async function hash(filename, opts) {
  return await hashFile(filename, opts);
}

function compare(a, b) {
  return new Promise((resolve, reject) => {
    require('filecompare')(a,b,(same) => {
      if (same) resolve();
      const e = new Error("not same");
      e.code = 'ENOCOMPARE';
      reject(e);
    }, 4096, 8192);
  });
}

async function compareZipWith(z, f) {
  const blobHash = await hashZip(z, { hash: 'sha256', encoding: 'hex' });
  const fileHash = await hash(f, { hash: 'sha256', encoding: 'hex' });
  if (blobHash != fileHash) {
    const e = new Error("not same");
    e.code = 'ENOCOMPARE';
    throw e;
  }
}

function readline(path) {
  return require('readline').createInterface({ input: require('fs').createReadStream(path) });
}

function zip2stream(from, options = {}) {
  return new Promise((resolve, reject) => {
    const reader = typeof from == 'string' ? createReadStream(from) : from;
    const gzip = require('zlib').createGzip();
    const zipper = reader.pipe(gzip);
    reader.on('error', err => {
      reader.destroy();
      reject(err);
    });
    resolve(zipper);
  });
}

function zip(from, to, options = {}) {
  return new Promise((resolve, reject) => {
    const reader = typeof from == 'string' ? createReadStream(from) : from;
    const writer = createWriteStream(to, Object.assign({ mode: 0o600 }, options));
    const gzip = require('zlib').createGzip();
    const task = reader.pipe(gzip).pipe(writer);
    function fail(err) {
      reader.destroy();
      writer.end();
      reject(err);
    }
    reader.on('error', fail);
    writer.on('error', fail);
    task.on('finish', err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function corruptBlobError(message) {
  const err = new Error(message);
  err.code = 'ECORRUPT';
  return err;
}

// Length of a gzip member header at the start of buffer, or -1 if
// the buffer does not yet hold the whole header. Throws ECORRUPT
// when the bytes cannot be a gzip header at all (appended garbage
// after the last member lands here, after the real content has
// already been streamed out).
function gzipHeaderLength(buffer) {
  if (buffer.length >= 1 && buffer[0] != 0x1f
      || buffer.length >= 2 && buffer[1] != 0x8b
      || buffer.length >= 3 && buffer[2] != 8) {
    throw corruptBlobError('not a gzip member (trailing garbage?)');
  }
  if (buffer.length < 10) return -1;
  const flags = buffer[3];
  let offset = 10;
  if (flags & 0x04) {           // FEXTRA
    if (buffer.length < offset + 2) return -1;
    offset += 2 + buffer.readUInt16LE(offset);
    if (buffer.length < offset) return -1;
  }
  if (flags & 0x08) {           // FNAME, zero terminated
    const end = buffer.indexOf(0, offset);
    if (end == -1) return -1;
    offset = end + 1;
  }
  if (flags & 0x10) {           // FCOMMENT, zero terminated
    const end = buffer.indexOf(0, offset);
    if (end == -1) return -1;
    offset = end + 1;
  }
  if (flags & 0x02) offset += 2;  // FHCRC
  if (buffer.length < offset) return -1;
  return offset;
}

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

// Inflate a blob file member by member, streaming the content to
// destination (a path, a writable stream, or null to discard) and
// hashing it as it goes. Unlike a plain gunzip pipe this reports
// appended garbage, a bad member CRC/size and truncation as
// ECORRUPT *after* the genuine content has been streamed, which is
// what cat needs: content on stdout, CORRUPT on stderr, non-zero
// exit. Returns { hash, size } of the inflated content.
async function inflateBlob(blobPath, destination, options = {}) {
  const handle = await fs.open(blobPath, 'r');
  const sum = crypto.createHash('sha256');
  let totalSize = 0;
  let members = 0;
  try {
    const { size: blobSize } = await handle.stat();
    let offset = 0;
    while (offset < blobSize) {
      let header = await readAt(handle, offset, Math.min(65536, blobSize - offset));
      let headerLength = gzipHeaderLength(header);
      while (headerLength == -1) {
        if (offset + header.length >= blobSize) {
          throw corruptBlobError(`truncated gzip header in ${blobPath}`);
        }
        header = await readAt(handle, offset, Math.min(header.length * 4, blobSize - offset));
        headerLength = gzipHeaderLength(header);
      }
      const member = { size: 0, crc: null };
      const counter = new Transform({
        transform(chunk, encoding, callback) {
          sum.update(chunk);
          member.size += chunk.length;
          member.crc = crc.crc32(chunk, member.crc === null ? undefined : member.crc);
          callback(null, chunk);
        }
      });
      const inflater = zlib.createInflateRaw();
      const reader = createReadStream(blobPath, { start: offset + headerLength });
      const writer = destination === null
        ? new Writable({ write(chunk, encoding, callback) { callback(); } })
        : typeof destination == 'string'
          ? createWriteStream(destination, { flags: members ? 'a' : 'w' })
          : destination;
      try {
        await pipeline(reader, inflater, counter, writer,
          { end: destination === null || typeof destination == 'string' });
      } catch(e) {
        if (e.code == 'ECORRUPT') throw e;
        throw corruptBlobError(`corrupt gzip data in ${blobPath}: ${e.message}`);
      }
      totalSize += member.size;
      members ++;
      const footerOffset = offset + headerLength + inflater.bytesWritten;
      const footer = await readAt(handle, footerOffset, 8);
      if (footer.length < 8) {
        throw corruptBlobError(`truncated gzip footer in ${blobPath}`);
      }
      if (footer.readUInt32LE(0) != (member.crc >>> 0)
          || footer.readUInt32LE(4) != (member.size % 4294967296)) {
        throw corruptBlobError(`gzip member check failed in ${blobPath}`);
      }
      offset = footerOffset + 8;
    }
  } finally {
    await handle.close();
  }
  if (!members) throw corruptBlobError(`empty blob ${blobPath}`);
  return { hash: sum.digest('hex'), size: totalSize };
}

async function unzip(from, to = null) {
  if (typeof from == 'string') {
    if (!to) {
      // Stream-returning form: plain gunzip, as before.
      return createReadStream(from).pipe(zlib.createGunzip());
    }
    const { hash } = await inflateBlob(from, to);
    return hash;
  }
  // Inflating a stream (a remote restore arriving compressed):
  // content is hash-checked by the caller where it matters.
  const gunzip = zlib.createGunzip();
  if (!to) return from.pipe(gunzip);
  const { stream: hasher, hash: hashPromise } = hashFile.createHashPassThrough({ hash: 'sha256', encoding: 'hex' });
  const writer = typeof to == 'string' ? createWriteStream(to) : to;
  await pipeline(from, gunzip, hasher, writer);
  return await hashPromise;
}

async function hashZip(zip, opts) {
  const { hash } = await inflateBlob(zip, null);
  return hash;
}

async function signature(source, opts) {
  const reader = typeof source == 'string' ? createReadStream(source) : source;
  const signature = { blockSize: opts.blockSize, blocks: [] };
  opts = Object.assign({}, opts);
  opts.signature = (index, offset, size, sum) => { signature.blocks.push({ sum }); };
  signature.hash = await hash(reader, opts);
  return signature;
}

module.exports = {
  stat,
  mkdir,
  rmdir,
  mkdirp,
  writeFile,
  readFile,
  open,
  readdir,
  hash,
  access,
  copy,
  readline,
  compare,
  move,
  link,
  unlink,
  chmod,
  utimes,
  chown,
  chstat,
  zip,
  zip2stream,
  unzip,
  compareZipWith,
  hashZip,
  inflateBlob,
  signature,
  ...FS.constants,
};
