const { BackupInstance, BackupOptions, BackupTarget, BackupLog } = require('./lib');
const url = require('url');
const path = require('path');
const server = require('./lib/server');
const fs = require('./lib/fs');

class BackupServer {
  static async exec(args) {
    const opts = (new BackupOptions()).parse(args);

    // Configure backup from options
    const { destination, verbose } = opts;
    const target = new BackupTarget({ destination, fast: true, verbose, fstype: 'hash-v5' });
    await target.connect(true);

    const port = opts.port || 4444;
    const bind = opts.bind || '0.0.0.0';
    const https = opts.https || (port.toString().substr(-3) == '443');
    const cert = opts.cert || '';
    const server = new BackupServer({ target, port, bind, https, cert, verbose });
    await server.run();
  }

  static getRequestBody(request) {
    return new Promise((resolve, reject) => {
      let body = [];
      request.on('data', chunk => {
        body.push(chunk);
      });
      request.on('error', reject);
      request.on('end', () => {
        body = Buffer.concat(body).toString();
        resolve(body)
      });
    });
  }

  constructor({ target, port, bind, https, cert, verbose }) {
    this.target = target;
    this.port = port;
    this.bind = bind;
    this.protocol = `http${https ? 's' : ''}`;
    if (https) {
      this.http = require('https');
    } else {
      this.http = require('http');
    }
    this.verbose = verbose;
    this.cert = cert;
    this.running = {};
  }

  async run() {
    let options;
    switch(this.protocol) {
      case 'https':
        options = { key: await fs.readFile(this.cert + 'key.pem'), cert: await fs.readFile(this.cert + 'cert.pem') };
        break;
    }
    await server.auth.setDb({ fn: path.join(this.target.getPath(), 'auth.json') });
    return new Promise((resolve, reject) => {
      const http = this.http = this.http.createServer(options, this.handleRequest.bind(this));
      http.on('error', reject);
      http.listen(this.port, this.bind, (err) => {
        if (err) return reject(err);
        console.log(`${this.protocol} server is running on port ${this.port}`);
        resolve();
      });
    });
  }

  getOpName({ userid, setname }) {
    return `${userid||'.'}/${setname}`;
  }

  registerOp({ type, request, userid, setname, token }) {
    const running = this.running;
    const backupId = this.getOpName({ userid, setname });
    const address = request.socket.remoteAddress;
    const port = request.socket.remotePort;
    const id = `${address}/${backupId}`;
    const other = running[backupId];
    if (other && other.id != id) {
      // other backup/restore running
      console.error(`${backupId} ${address}:${port} ${id} already exists for ${other.id} ${other.client} ${token}`)
      return { error: 403, type: other.type, id };
    }
    return running[backupId] = { type, client: `${address}:${port}`, id, token };
  }

  getOp({ userid, setname }) {
    const running = this.running;
    const backupId = this.getOpName({ userid, setname });
    return running[backupId];
  }

  removeOp({ userid, setname }) {
    const running = this.running;
    const backupId = this.getOpName({ userid, setname });
    delete running[backupId];
  }

  // Backup Service

  // TODO: break down

  writeHead(response, code, message, headers) {
    if (typeof message == "object") {
      headers = message;
      message = undefined;
    }
    if (this.verbose) console.log(`${code}${message?' '+message:''}${headers?' '+JSON.stringify(headers):''}`);
    response.writeHead(code, message, headers);
  }

  expireRunning() {
    const tokens = server.auth.tokens;
    Object.keys(this.running).forEach(key => {
      const backup = this.running[key];
      if (backup.token && !tokens[backup.token]) {
        // login has expired for backup
        fs.unlink(backup.instance._log.getLogName("running"));
        delete this.running[key];
      }
    });
  }

  async handleRequest(request, response) {
    server.auth.expire(900);               // expire logins after 15 mins inactivity
    this.expireRunning();                  // remove backups for expired logins
    try {
      if (this.verbose) console.log(`${request.method} ${request.url}`);
      const uri = url.parse(request.url, true);
      const parts = uri.pathname.split('/').slice(1);
      const target = this.target;
      const running = this.running;
      let setname, when, verbose, op, body, hash, size, key, verb, auth;
      switch(verb = parts.shift()) {
        case 'auth':
          await server.auth.process({ parts, request, response, key: await BackupServer.getRequestBody(request) });
          return;
      }

      // Every request needs a login: auth.json is required and
      // validated at startup, there is no unauthenticated mode.
      let token, userid;
      {
        const authorization = (request.headers['authorization'] || '').split(' ');
        if (authorization.length == 2 && authorization[0] == 'token') {
          const address = request.socket.remoteAddress;
          token = authorization[1];
          auth = await server.auth.authenticate({ address, token });
          if (auth) userid = auth.login.userid;
        } else {
          auth = null;
        }
        if (!auth) {
          this.writeHead(response, 403, 'not allowed');
          response.end();
          return;
        }
      }

      switch(verb) {
        case 'fs':
          switch(parts.shift()) {
            case 'has': {
              key = parts.shift().split('.');
              // Default: has a *good* copy (corrupt reports missing
              // so the client re-uploads). ?exists=1 is existence
              // only, for the unchanged-file reuse check.
              const has = uri.query.exists
                ? await target.fs().exists(key[2], key[0], key[1])
                : await target.fs().has(key[2], key[0], key[1]);
              this.writeHead(response, has ? 200 : 404);
              response.end();
              return;
            }
            case 'put':
              hash = parts.shift();
              size = parts.shift();
              if (!/^[0-9a-f]{64}$/.test(hash || '') || !/^[0-9]+$/.test(size || '')) {
                this.writeHead(response, 400, 'invalid hash or size');
                response.end();
                request.destroy();
                return;
              }
              // store() verifies the upload inflates to this hash
              // and size before renaming it into place.
              await target.fs().put(request, size, hash, { isAlreadyCompressed: true });
              this.writeHead(response, 200, 'OK');
              response.end();
              return;
            case 'clean':
              // Legacy endpoint for old clients, which send no
              // preview/yes distinction and expect immediate
              // deletion. New clients use POST /clean.
              await this.target.clean({ yes: true });
              this.writeHead(response, 200, 'OK');
              response.end();
              return;
            case 'get':
              key = parts.shift().split('.');
              this.writeHead(response, 200, 'OK');
              await target.fs().restore(key[2], key[0], key[1], response, true);
              response.end();
              return;
          }
          break;
        case 'log':
          switch(parts.shift()) {
            case 'get':
              setname = parts.shift();
              if (setname) {
                when = parts.shift() || 'current';
                let instance;
                switch(when) {
                  case 'last':
                    instance = new BackupInstance({ target, setname, userid });
                    const lastBackup = await instance.log().getLastBackup();
                    if (lastBackup) {
                      this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/json' })
                      response.write(JSON.stringify(lastBackup));
                    } else {
                      this.writeHead(response, 401, 'No Backups');
                    }
                    response.end();
                    return;
                  default:
                    // Return requested backup list
                    instance = new BackupInstance({ target, setname, userid });
                    const lines = await instance.getLinesFromInstanceLog(when);
                    this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/json' })
                    response.write(JSON.stringify(lines));
                    response.end();
                    return;
                }
              } else {
                this.writeHead(response, 503, 'invalid request, setname not specified');
                response.end();
                return;
              }
              break;
            default:
              this.writeHead(response, 503, 'invalid request, action not specified');
              response.end();
              return;
          }
          break;
        case 'verify':
          setname = parts.shift();
          if (setname == '-') setname = undefined;
          when = parts.shift();
          verbose = uri.query.verbose == true;
          response.setHeader('Content-Type', 'text/plain; charset=utf-8');
          response.setHeader('Transfer-Encoding', 'chunked');
          this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/plain' });
          await this.target.verify({ setname, when, userid, verbose, log: (s) => {
            response.write(s+'\n');
            if (this.verbose) console.log(s);
          }});
          response.end();
          if (this.verbose) console.log('Verify complete');
          return;
        case 'list':
          setname = parts.shift();
          if (setname == '-') setname = undefined;
          when = parts.shift();
          const filter = {};
          this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/plain' });
          await this.target.list({ setname, when, userid, filter, log: (s) => {
            response.write(s+'\n');
          }});
          response.end();
          return;
        case 'clean': {
          // Preview by default, delete only with yes: body is JSON
          // { yes, dryRun }, report lines are the response body.
          body = await BackupServer.getRequestBody(request);
          const cleanOpts = body ? JSON.parse(body) : {};
          const lines = [];
          await this.target.clean({
            yes: !!cleanOpts.yes,
            dryRun: !!cleanOpts.dryRun,
            log: (line) => lines.push(line),
          });
          this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/plain' });
          response.write(lines.join('\n') + '\n');
          response.end();
          return;
        }
        case 'cat': {
          // One file per request, streamed: POST /cat/<set>/<when>
          // with JSON body { path }. Headers carry the entry so the
          // client can name a corrupt blob after streaming it.
          setname = parts.shift() || 'default';
          when = parts.shift() || 'current';
          body = await BackupServer.getRequestBody(request);
          const catPath = JSON.parse(body).path;
          const instance = new BackupInstance({ target, setname, userid });
          const lines = await instance.getLinesFromInstanceLog(when);
          const entry = lines.find(
            line => (line.type == 'F' || line.type == 'D') && line.path == catPath);
          if (!entry) {
            this.writeHead(response, 404, 'not in backup');
            response.end(`${catPath} is not in backup ${setname}.${when}`);
            return;
          }
          if (entry.type != 'F') {
            this.writeHead(response, 400, 'not a file');
            response.end(`${catPath} is not a file in backup ${setname}.${when}`);
            return;
          }
          this.writeHead(response, 200, 'OK', {
            'Content-Type': 'application/octet-stream',
            'X-DDB-Hash': entry.hash,
            'X-DDB-Variant': entry.variant,
            'X-DDB-Size': entry.size,
          });
          await target.fs().cat(entry, response);
          response.end();
          return;
        }
        case 'rm': {
          // POST /rm with JSON { setname, when, dryRun, yes, args };
          // scoped to the authenticated userid, report is the body.
          body = await BackupServer.getRequestBody(request);
          const rmOpts = JSON.parse(body);
          const lines = [];
          await this.target.rm({
            setname: rmOpts.setname,
            when: rmOpts.when,
            userid,
            dryRun: !!rmOpts.dryRun,
            yes: !!rmOpts.yes,
            log: (line) => lines.push(line),
          }, rmOpts.args || []);
          this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/plain' });
          response.write(lines.join('\n') + '\n');
          response.end();
          return;
        }
        case 'backup':
          switch(parts.shift()) {
            case 'create':
              setname = parts.shift();
              op = this.registerOp({ type: 'backup', request, userid, setname, token });
              if (op.error) {
                this.writeHead(response, op.error, `${op.type} is already running for ${op.id}`);
                response.end();
                return;
              }
              try {
                op.instance = new BackupInstance({ target, setname, userid });
                await op.instance.createNewInstance({ comment: "server/backup/create" });
                console.log(`${(new Date()).toISOString()}: New backup started for ${setname} by ${op.client}`);
                this.writeHead(response, 200, op.id);
                response.end();
              } catch(e) {
                console.log(`${(new Date()).toISOString()}: Failed to start for ${setname} by ${op.client}`);
                console.dir(e);
                this.removeOp({ userid, setname });
                throw e;
              }
              return;
            case 'log':
              setname = parts.shift();
              op = this.getOp({ userid, setname });
              if (!op || !op.instance || op.token != token) {
                this.writeHead(response, 401, 'backup is not running');
                response.end();
                return;
              }
              body = await BackupServer.getRequestBody(request);
              if (body) {
                switch(parts.shift()) {
                  case 'source':
                    const root = JSON.parse(body);
                    if (this.verbose) console.log(`source ${body}`);
                    await op.instance.log().writeSourceEntry({ root });
                    break;
                  case 'entry':
                    const entry = JSON.parse(body);
                    if (this.verbose) console.log(`entry ${body}`);
                    await op.instance.log().writeEntry(
                      Object.assign(entry, {
                        ctime: new Date(entry.ctime),
                        mtime: new Date(entry.mtime),
                      })
                    );
                    break;
                }
                this.writeHead(response, 200, 'OK');
                response.end();
                return;
              }
              this.writeHead(response, 401, 'invalid request, no body');
              response.end();
              return;
            case 'finish':
              setname = parts.shift();
              op = this.getOp({ userid, setname });
              if (!op || !op.instance || op.token != token) {
                this.writeHead(response, 401, 'backup is not running');
                response.end();
              }
              body = await BackupServer.getRequestBody(request);
              await op.instance.log().finish(body);
              this.writeHead(response, 200, 'backup completed');
              response.end();
              return;
            case 'complete':
              setname = parts.shift();
              const when = parts.shift();
              op = this.getOp({ userid, setname });
              if (!op || !op.instance || op.token != token) {
                this.writeHead(response, 401, 'backup is not running');
                response.end();
              }
              await op.instance.complete(when);
              this.removeOp({ userid, setname });
              console.log(`${(new Date()).toISOString()}: Backup complete for ${setname} by ${op.client}`);
              this.writeHead(response, 200, 'backup completed');
              response.end();
              return;
            case 'abandon':
              setname = parts.shift();
              op = this.getOp({ userid, setname });
              if (!op || !op.instance || op.token != token) {
                this.writeHead(response, 401, 'backup is not running');
                response.end();
              }
              this.removeOp({ userid, setname });
              this.writeHead(response, 200, 'backup abandoned');
              response.end();
              return;
          }
          break;
        case 'restore':
          switch(parts.shift()) {
            case 'get':
              setname = parts.shift();
              when = parts.shift() || 'current';
              body = await BackupServer.getRequestBody(request);
              const filter = (body && JSON.parse(body)) || { filters: [] };
              const address = request.socket.address();
              console.log(`Restore started for ${setname}.${when} filter ${filter.filters.join(' ')} by ${address.address}:${address.port}`);
              const instance = new BackupInstance({ target, setname, userid });
              if (await instance.exists(when)) {
                this.writeHead(response, 200, 'OK', { 'Content-Type': 'text/json' });
                await instance.restore({ when, filter }, (entry) => {
                  let output;
                  switch(entry.type) {
                    case 'SOURCE':
                      output = `${entry.type} ${BackupLog.formatSourceRoot(entry.root)}`;
                      break;
                    default:
                      output = BackupLog.entryToString(entry);
                      break;
                  }
                  if (this.verbose) console.log(output);
                  response.write(output + '\n');
                });
              } else {
                const message = `Restore failed, specified backup ${setname}.${when} does not exist`;
                response.writeHead(503, message);
                console.error(message);
              }
              response.end();
              return;
          }
          break;
      }
      this.writeHead(response, 400); // Bad Request
      response.end();
    } catch(e) {
      console.error(`${e.code == 'ECORRUPT' ? 422 : 503} ${e.toString()}`);
      if (!response.headersSent) {
        this.writeHead(response, e.code == 'ECORRUPT' ? 422 : 503, 'error');
        response.end(e.message);
      } else {
        // Mid-stream failure (e.g. corrupt blob during cat): the
        // content already sent stands, then cut the connection so
        // the client knows it did not complete cleanly.
        response.destroy(e);
      }
    }
  }
}

module.exports = BackupServer;
