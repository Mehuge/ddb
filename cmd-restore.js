const { BackupTarget, BackupSource, BackupSet, BackupRestore, BackupOptions } = require('./lib');
const { memstats } = require('./lib/debug');

class Restore {
	static async exec(args) {

		// Parse backup options
		const opts = (new BackupOptions({ setname: 'default', sources: [] })).parse(args);

		// Configure backup from options
    const { destination, verbose, setname, when, filter, output, force, accessKey, userid } = opts;
		const target = new BackupTarget({ destination, verbose, accessKey });
		await target.connect();

    // login
    accessKey && await target.login();

		// Start the restore
		await target.restore({ setname, when, filter, output, force, verbose, userid });

    // logout
    accessKey && await target.logout();

    // cleanup
    target.destroy();

    // dump memory stats
    if (verbose) memstats();
	}
};

module.exports = Restore;
