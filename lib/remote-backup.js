
const { Readable, PassThrough, finished } = require('stream');
const finishedAsync = require('util').promisify(finished);
const RemoteInstance = require('./remote-instance');
const { memtrack } = require('./debug');
const pump = require('pump');

class RemoteBackup {
  constructor({ protocol, hostname, host, port, verbose }) {
    this.protocol = protocol;
    this.host = hostname || host;
    this.port = port;
    this.verbose = verbose;
    this.base = `${protocol}//${host}:${port}`;
	switch(protocol) {
	case 'http:': this.http = require('http'); break;
	case 'https:': this.http = require('https'); break;
	}
    this.token == null;
    this.agent = new this.http.Agent({
      keepAlive: true,
      maxSockets: 1,
      keepAliveMsecs: 3000
    });
    this.baseRequest = {
      agent: this.agent,
      protocol: this.protocol,
      host: this.host,
      port: this.port,
    };
  }

  request({ path, options = {}, body, query, onbody }) {
    // console.log(this.protocol, this.host, this.port, path, options, body, query, onbody);
    return new Promise((resolve, reject) => {
      if (query) {
        path += '?' + Object.keys(query).map(k => `${k}=${query[k]}`).join('&');
      }
      options = Object.assign({}, this.baseRequest, options, { path });
      if (body) options.method = 'POST';
      const request = this.http.request(options, async res => {
        if (onbody) {
          try {
            await onbody(res)
            return resolve({ res });
          } catch(err) {
            console.error(err);
            return reject(err);
          }
        } else {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString();
            resolve({ res, body });
          });
          res.on('error', (err) => {
            console.error(err);
            reject(err);
          });
        }
      });
      if (this.token) request.setHeader('Authorization', `token ${this.token}`);
      request.on('error', reject);
      if (!body) {
        request.end();
        return;
      }
      if (body instanceof Readable && body.readable) {
        pump(body, request, err => {
          if (err) reject(err); 
          request.end();
        });
      } else if (typeof body == 'string') {
        request.write(body);
        request.end();
      } else {
        request.setHeader('Content-Type', 'text/json');
        request.write(JSON.stringify(body));
        request.end();
      }
    });
  }

  async login({ accessKey }) {
    const { res, body } = await this.request({ path: `/auth/login`, body: accessKey });
    if (res.statusCode == 200) {
      this.token = res.statusMessage;
      return;
    }
    throw new Error(`${res.statusCode} ${res.statusMessage}`);
  }

  async logout() {
    const { res, body } = await this.request({ path: `/auth/logout` });
    if (res.statusCode == 200) {
      return;
    }
    throw new Error(`${res.statusCode} ${res.statusMessage}`);
  }

  async backup({ backupset, comment }) {
    const target = this;
    const instance = this.instance = new RemoteInstance({ target, setname: backupset.setname })
    await instance.createNewInstance({ comment });
    return await backupset.backupTo(instance);
  }

  async clean({ dryRun, yes } = {}) {
    if (dryRun && yes) {
      throw new Error('--yes and --dry-run contradict each other');
    }
    const { res, body } = await this.request({
      path: '/clean',
      body: { dryRun: !!dryRun, yes: !!yes },
    });
    if (res.statusCode != 200) {
      throw new Error(`remote clean failed: ${res.statusCode} ${body || res.statusMessage}`);
    }
    if (body) process.stdout.write(body.endsWith('\n') ? body : body + '\n');
  }

  async cat({ setname, when, userid }, args) {
    if (userid) throw new Error('--userid is for local/server-side use; the remote access key decides whose backups these are');

    for (const file of args) {
      let entry = {};
      try {
        const { res } = await this.request({
          path: `/cat/${setname || 'default'}/${when || 'current'}`,
          body: { path: file },
          onbody: async (reader) => {
            entry = {
              hash: reader.headers['x-ddb-hash'],
              variant: reader.headers['x-ddb-variant'],
              size: reader.headers['x-ddb-size'],
            };
            if (reader.statusCode != 200) {
              const chunks = [];
              for await (const chunk of reader) chunks.push(chunk);
              throw new Error(Buffer.concat(chunks).toString());
            }
            await new Promise((resolve, reject) => {
              reader.on('data', chunk => process.stdout.write(chunk));
              reader.on('end', resolve);
              reader.on('error', reject);
              reader.on('aborted', () => reject(new Error('connection cut mid-stream')));
            });
          }
        });
        if (res.statusCode != 200) {
          throw new Error(`remote cat failed: ${res.statusCode}`);
        }
      } catch(e) {
        if (entry.hash) {
          console.error(`CORRUPT ${entry.hash} ${entry.variant} ${entry.size} ${file}`);
        }
        throw e;
      }
    }
  }

  async rm({ setname, when, dryRun, yes, userid }, args) {
    if (userid) throw new Error('--userid is for local/server-side use; the remote access key decides whose backups these are');

    if (dryRun && yes) {
      throw new Error('--yes and --dry-run contradict each other');
    }
    const { res, body } = await this.request({
      path: '/rm',
      body: { setname, when, dryRun: !!dryRun, yes: !!yes, args },
    });
    if (res.statusCode != 200) {
      throw new Error(`remote rm failed: ${res.statusCode} ${body || res.statusMessage}`);
    }
    if (body) process.stdout.write(body.endsWith('\n') ? body : body + '\n');
  }

  async list({ setname, when, filter, sources, since, userid }) {
    if (userid) throw new Error('--userid is for local/server-side use; the remote access key decides whose backups these are');

    const path = [ '/list', setname || '-' ];
    if (when) path.push(when);
    const { res, body } = await this.request({ path: path.join('/'), query: { verbose: 1 } });
    if (res.statusCode != 200) {
      throw new Error(`remote list failed: ${res.statusCode} ${body || res.statusMessage}`);
    }
    if (body) process.stdout.write(body.endsWith('\n') ? body : body + '\n');
  }

  async verify({ setname, when, userid }) {
    if (userid) throw new Error('--userid is for local/server-side use; the remote access key decides whose backups these are');

    const path = [ '/verify', setname || '-' ];
    if (when) path.push(when);
    let bad = 0;
    let sawError = false;
    let part = '';
    const { res, body } = await this.request({
      path: path.join('/'),
      query: { verbose: this.verbose ? 1 : 0 },
      onbody: reader => {
        return new Promise((resolve, reject) => {
          reader.on('data', chunk => {
            memtrack();
            const lines = (part + chunk.toString()).split('\n');
            part = lines.pop();  // remove last incomplete line (might be '')
            lines.forEach(l => {
              const summary = l.match(/^Verified \d+ files, (\d+) bad\./);
              if (summary) bad += parseInt(summary[1]);
              if (/^(ERROR|Damaged|Missing|CORRUPT|MISSING) /.test(l)
                  || /Damaged [1-9]|Missing [1-9]/.test(l)) sawError = true;
              console.log(l);
            });
          });
          reader.on('end', () => { resolve(); });
          reader.on('error', e => { reject(e); });
        });
      }
    });
    if (res.statusCode != 200 || bad || sawError) {
      throw new Error(
        `remote verify failed: status ${res.statusCode}, ${bad} bad files`);
    }
    if (this.verbose) console.log('Backup Verified');
  }

  async complete({ backupset }) {
    await backupset.complete();
  }

  async restore(opts) {
    const { setname, userid } = opts;
    if (userid) throw new Error('--userid is for local/server-side use; the remote access key decides whose backups these are');

    const target = this;
    const instance = new RemoteInstance({ target, setname })
    return await instance.restore(opts);
  }

  destroy() {
    this.agent.destroy();
  }

}

module.exports = RemoteBackup;
