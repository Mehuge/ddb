const { BackupTarget, BackupOptions } = require('./lib');

class Rm {
  static async exec(args) {

    // Parse backup options
    const opts = (new BackupOptions({ /* when: 'current' */ })).parse(args);

    // Configure backup from options
    const { fstype, verbose, destination, setname, when, accessKey, dryRun, yes, userid } = opts;
    const target = new BackupTarget({ destination, fstype, verbose , accessKey});
    await target.connect(false);

    // login
    accessKey && await target.login();

    // Rm
    await target.rm({ setname, when, verbose, dryRun, yes, userid }, opts.args);

    // logout
    accessKey && await target.logout();

    // cleanup
    target.destroy();
  }
};

module.exports = Rm;
