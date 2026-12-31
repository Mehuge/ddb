const path = require('path');
const fs = require('./fs');

class BackupOptions {
  constructor(options = {}) {
    this.config = options.config;
    delete options.config;
    this.options = { ...options, args: [], filter: { subdirs:[], filters: [] } };
  }
  parse(args) {
    if (this.config) this.processConfig(this.config);
    const opts = this.options;
    let source;
    while (args.length) {
      const arg = args[0].split('=');
      args.shift();
      switch(arg[0]) {

      /* ************** */
      /* common options */
      /* ************** */

      case '--to': case '--dest':
        let to = arg[1] || args.shift();
        if (to.substr(0,5) == 'http:' || to.substr(0,6) == 'https:') {
          opts.destination = to;
          opts.client = true;
        } else {
          if (!path.isAbsolute(to)) to = path.join(process.cwd(), to);
          opts.destination = path.normalize(to);
        }
        break;
      case '--access-key':
        // for use on a client, maps to a userid
        opts.accessKey = arg[1] || args.shift();
        break;
      case '--config':
        opts.configPath = arg[1] || args.shift();
        break;
      case '--userid':
        // for use on the server, if want to list, verify or restore a users
        // backups, specify the userid.
        opts.userid = arg[1] || args.shift();
        break;
      case '--verify':
        opts.verify = true;
        break;
      case '--compare':             // compare implies verify
      case '--verify-and-compare':
        opts.verify = true;
        opts.compare = true;
        break;
      case '--set-name': case '--setname':
        opts.setname = arg[1] || args.shift();
        break;
      case '--from': case '--source':
        let src = arg[1] || args.shift();
        if (!path.isAbsolute(src)) src = path.join(process.cwd(), src);
        if (!source && this.config) opts.sources = [];
        opts.sources.push(source = { src: path.normalize(src), subdirs: [], filters: [] });
        break;
      case '--include':
        (source ? source : opts.filter).filters.push(`+${arg[1] || args.shift()}`);
        break;
      case '--exclude':
        (source ? source : opts.filter).filters.push(`-${arg[1] || args.shift()}`);
        break;
      case '--subdir':
        (source ? source : opts.filter).subdirs.push(arg[1] || args.shift());
        break;
      case '--deep-scan':
        opts.deepscan = true;
        break;
      case '--verbose':
        opts.verbose = true;
        break;
      case '--terse':
        opts.terse = true;
        break;
      case '--older-than':
        throw new Error('--older-than was never implemented and has been removed');
      case '--when': case '--instance':                 /* list & restore */
        opts.when = arg[1] || args.shift();
        break;
      case '--current':
        opts.when = 'current';
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--yes':
        opts.yes = true;
        break;

      /* ************** */
      /* backup options */
      /* ************** */

      case '--fstype':
        opts.fstype = arg[1] || args.shift();
        break;
      case '--no-backup':
        opts.backup = false;
        break;
      case '--fast':
        throw new Error('--fast has been removed: existing blobs are always checked before being trusted');
      case '--clean':
        opts.clean = true;
        break;
      case '--check-hash':
        opts.checkHash = true;
        break;
      case '--comment':
        opts.comment = arg[1] || args.shift();
        if (/[\r\n]/.test(opts.comment)) {
          throw new Error('--comment must be a single line');
        }
        break;

      /* ************ */
      /* list options */
      /* ************ */

      case '--sources':
        opts.sources = true;
        break;
      case '--since':
        opts.since = arg[1] || args.shift();
        if (opts.since) { // YYYY-MM-DDTHH:MM:SS.mmmZ
          if (opts.since.length < 24) {
            opts.since += "1970-01-01T00:00:00.000Z".substr(opts.since.length);
          }
          opts.since = new Date(opts.since);
          if (isNaN(opts.since)) {
            throw new Error('--since date is invalid');
          }
        }
        break;

      /* *************** */
      /* verify options */
      /* *************** */

      case '--compare-with':
        let compareWith = arg[1] || args.shift();
        if (!path.isAbsolute(compareWith)) compareWith = path.join(process.cwd(), compareWith);
        opts.compareWith = compareWith;
        opts.compare = true;    // --compare-with implies --compare
        opts.verify = true;     // --compare implies --verify
        break;

      /* *************** */
      /* restore options */
      /* *************** */

      case '--output':                              // restore --output where to write files (overrides --from)
        let output = arg[1] || args.shift();
        if (!path.isAbsolute(output)) output = path.join(process.cwd(), output);
        opts.output = path.normalize(output);
        break;
      case '--force':                              // restore --output where to write files (overrides --from)
        opts.force = true;
        break;


      /* *************** */
      /* server options */
      /* *************** */
      case '--bind':
        opts.bind = (arg[1] || args.shift());
        break;
      case '--port':
        opts.port = (arg[1] || args.shift()) | 0;
        break;
      case '--http':
        opts.https = false;
        break;
      case '--https':
        opts.https = true;
        break;
      case '--cert':
        opts.cert = arg[1] || args.shift();
        opts.https = true;
        break;
      
      default:
        opts.args.push(arg[0]);
        break;
      }
    }
    return opts;
  }
  processConfig(json) {
    // .ddb.json backup config. Fields: destination, setname,
    // sources [{src, subdirs, filters}], source (single-source
    // fallback), subdirs and filters (global, apply to every
    // source). Filter strings carry their sign, as on the command
    // line after --exclude/--include: "-node_modules", "+keep.log".
    // Command-line flags override: destination/setname replace,
    // the first --source replaces the configured sources, global
    // --exclude/--include/--subdir add to the configured globals.
    const fail = (message) => {
      throw new Error(`Invalid ${json.configFile || '.ddb.json'}: ${message}`);
    };
    const known = ['command', 'configFile', 'destination', 'setname',
      'sources', 'source', 'subdirs', 'filters'];
    for (const key of Object.keys(json)) {
      if (!known.includes(key)) fail(`unknown field "${key}"`);
    }
    const stringField = (value, name) => {
      if (value !== undefined && typeof value != 'string') {
        fail(`"${name}" must be a string`);
      }
      return value;
    };
    const stringList = (value, name) => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.some(v => typeof v != 'string')) {
        fail(`"${name}" must be an array of strings`);
      }
      return [...value];
    };
    const filterList = (value, name) => {
      const filters = stringList(value, name);
      for (const filter of filters) {
        if (!/^[+-].+/.test(filter)) {
          fail(`"${name}" entries must start with - (exclude) or + (include): ${filter}`);
        }
      }
      return filters;
    };
    const destination = stringField(json.destination, 'destination');
    if (destination !== undefined) {
      this.options.destination =
        /^https?:/.test(destination) || path.isAbsolute(destination)
          ? destination
          : path.normalize(path.join(process.cwd(), destination));
    }
    const setname = stringField(json.setname, 'setname');
    if (setname !== undefined) this.options.setname = setname;
    let sources = json.sources;
    if (sources === undefined && json.source !== undefined) {
      sources = [{ src: stringField(json.source, 'source') }];
    }
    if (sources !== undefined) {
      if (!Array.isArray(sources)) fail('"sources" must be an array');
      this.options.sources = sources.map((source, index) => {
        if (!source || typeof source != 'object' || Array.isArray(source)) {
          fail(`"sources[${index}]" must be an object`);
        }
        for (const key of Object.keys(source)) {
          if (!['src', 'subdirs', 'filters'].includes(key)) {
            fail(`unknown field "sources[${index}].${key}"`);
          }
        }
        const src = stringField(source.src, `sources[${index}].src`);
        if (!src) fail(`"sources[${index}].src" is required`);
        return {
          src: path.normalize(path.isAbsolute(src)
            ? src : path.join(process.cwd(), src)),
          subdirs: stringList(source.subdirs, `sources[${index}].subdirs`),
          filters: filterList(source.filters, `sources[${index}].filters`),
        };
      });
    }
    this.options.filter = {
      subdirs: stringList(json.subdirs, 'subdirs'),
      filters: filterList(json.filters, 'filters'),
    };
  }

  get() {
    return this.options;
  }

  // Extract an explicit --config <path> / --config=<path> from
  // backup arguments, so the file can be loaded before parsing.
  static configPathFromArgs(args) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] == '--config') {
        if (i + 1 >= args.length) throw new Error('--config needs a path');
        return args[i + 1];
      }
      if (args[i].startsWith('--config=')) return args[i].substr(9);
    }
    return null;
  }

  // Load .ddb.json from the current directory, or the explicit
  // --config path when given. A missing auto-discovered file is
  // the normal no-config path; a missing explicit file, unreadable
  // file or invalid JSON is a loud error.
  static async loadConfig(command, configFile = null) {
    const explicit = !!configFile;
    const resolved = path.resolve(process.cwd(), configFile || '.ddb.json');
    let text;
    try {
      text = await fs.readFile(resolved, 'utf8');
    } catch (e) {
      throw new Error(`cannot read config file ${resolved}: ${e.message}`);
    }
    if (text === null) {
      // lib/fs readFile reports a missing file as null.
      if (!explicit) return undefined;
      throw new Error(`cannot read config file ${resolved}: no such file`);
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error(`invalid JSON in ${resolved}: ${e.message}`);
    }
    if (!json || typeof json != 'object' || Array.isArray(json)) {
      throw new Error(`Invalid ${resolved}: top level must be an object`);
    }
    return { command, configFile: resolved, ...json };
  }

}

module.exports = BackupOptions;
