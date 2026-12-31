const fs = require('./fs');
const net = require('net');

// auth.json is required and validated strictly: a missing,
// malformed or empty auth file refuses to start the server rather
// than serving the store wide open. Shape:
//   { "keys": { "<access-key>": { "userid": "alice",
//                                 "allow": ["127.0.0.1", "10.0.0.0/8"] } } }
// allow entries are exact addresses, CIDR ranges, or "*" for any.
module.exports = class {
  constructor({ fn }) {
    this.fn = fn;
    this.auth = null;
  }

  async load() {
    const data = await fs.readFile(this.fn, 'utf8');
    if (data === null) {
      throw new Error(
        `refusing to start: no auth.json at ${this.fn}. `
        + 'Create one with at least one access key, userid and allow list; '
        + 'the server no longer runs unauthenticated.');
    }
    let auth;
    try {
      auth = JSON.parse(data);
    } catch(e) {
      throw new Error(`refusing to start: auth.json at ${this.fn} is not valid JSON: ${e.message}`);
    }
    this.auth = validateAuth(auth, this.fn);
  }

  exists() {
    return this.auth != null;
  }

  authenticate({ key, address }) {
    if (!this.auth) return;
    const account = this.auth.keys[key];
    if (!account) return;
    if (addressAllowed(account.allow, address)) return account;
    return;
  }
};

function validateAuth(auth, fn) {
  function refuse(reason) {
    throw new Error(`refusing to start: auth.json at ${fn} ${reason}`);
  }
  if (!auth || typeof auth != 'object' || !auth.keys
      || typeof auth.keys != 'object' || !Object.keys(auth.keys).length) {
    refuse('must contain a non-empty "keys" object');
  }
  for (const [key, account] of Object.entries(auth.keys)) {
    if (!key) refuse('contains an empty access key');
    if (!account || typeof account != 'object') {
      refuse(`key entry is not an object`);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(account.userid || '')) {
      refuse(`has an unsafe or missing userid`);
    }
    if (!Array.isArray(account.allow) || !account.allow.length) {
      refuse(`for userid ${account.userid} must have a non-empty "allow" list`);
    }
    for (const entry of account.allow) {
      if (!validAllowEntry(entry)) {
        refuse(`for userid ${account.userid} has an invalid allow entry: ${entry}`);
      }
    }
  }
  return auth;
}

function validAllowEntry(entry) {
  if (entry == '*') return true;
  if (typeof entry != 'string') return false;
  const [address, bits] = entry.split('/');
  const family = net.isIP(address);
  if (!family) return false;
  if (bits === undefined) return true;
  const prefix = Number(bits);
  return Number.isInteger(prefix) && prefix >= 0
    && prefix <= (family == 4 ? 32 : 128);
}

function normaliseAddress(address) {
  // A dual-stack socket reports IPv4 peers as ::ffff:a.b.c.d;
  // allow lists are written in plain IPv4.
  if (address && address.startsWith('::ffff:') && net.isIPv4(address.slice(7))) {
    return address.slice(7);
  }
  return address;
}

function addressAllowed(allow, address) {
  const peer = normaliseAddress(address);
  for (const entry of allow) {
    if (entry == '*') return true;
    if (normaliseAddress(entry) == peer) return true;
    if (entry.includes('/')) {
      const [range, bits] = entry.split('/');
      const checker = new net.BlockList();
      try {
        checker.addSubnet(range, parseInt(bits, 10), net.isIPv6(range) ? 'ipv6' : 'ipv4');
        if (checker.check(peer, net.isIPv6(peer) ? 'ipv6' : 'ipv4')) return true;
      } catch(e) {
        // invalid entries are refused at load; ignore here
      }
    }
  }
  return false;
}
