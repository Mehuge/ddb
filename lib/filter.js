
class Filter {
  constructor({ filters }) {
    this.filters = filters ? [...filters] : [];
    this._init();
  }
  _init() {
    function re(patterns) {
      const res = [];

      // Escape one path component for use in a RegExp. `*` is the
      // only wildcard; every other character (including regex
      // syntax such as `?`, `[ ]` and `+`) is literal. A run of
      // stars inside a component behaves like one star: `**` only
      // crosses folders when it is a whole component.
      function escapeComponent(component) {
        return component
          .replace(/\*+/g, '\u0000STAR\u0000')
          .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
          .replace(/\u0000STAR\u0000/g, '[^/\\\\]*');
      }

      // Convert pattern components into a RegExp matching a whole
      // relative path, or an ancestor folder of it (so a pattern
      // matching a folder also matches everything under it). A
      // trailing-slash pattern matches a folder's contents only,
      // never the folder itself.
      function makeRe(components, directoryOnly) {
        let source = '^';
        let separatorNeeded = false;
        components.forEach((component, index) => {
          if (component === '**') {
            if (components.length === 1) {
              source += directoryOnly ? '.+[/\\\\].*' : '.*';
              separatorNeeded = false;
              return;
            }
            if (index === 0) {
              source += '(?:.+[/\\\\])?';
              separatorNeeded = false;
              return;
            }
            if (index === components.length - 1) {
              source += '[/\\\\].+';
              separatorNeeded = false;
              return;
            }
            source += '(?:[/\\\\][^/\\\\]+)*';
            separatorNeeded = true;
            return;
          }
          if (separatorNeeded) source += '[/\\\\]';
          source += escapeComponent(component);
          separatorNeeded = true;
        });
        const lastComponent = components[components.length - 1];
        if (directoryOnly && lastComponent !== '**') {
          source += '[/\\\\].*';
        }
        if (!directoryOnly && lastComponent !== '**') {
          // Whole-component boundary: `.git` must not match
          // `.gitignore`, `*.log` must not match `a.log.txt`.
          source += '(?:[/\\\\].*)?';
        }
        return new RegExp(source + '$');
      }

      for (let i = 0; i < patterns.length; i++) {
        const pattern = patterns[i];
        const type = pattern[0];
        const splitPat = pattern.split(/[\\/]/g);
        let p = pattern.substr(1).replace(/\\/g, '/');

        // Gitignore-style anchoring: a pattern with no slash in it
        // (a trailing slash does not count) matches at any depth,
        // root included. A pattern with a slash elsewhere, or a
        // leading `/` or `./`, is anchored at the source root.
        const directoryOnly = p.endsWith('/');
        p = p.replace(/\/+$/, '');
        let anchored = false;
        if (p.startsWith('/')) {
          anchored = true;
          p = p.replace(/^\/+/, '');
        }
        if (p.startsWith('./')) {
          anchored = true;
          p = p.substr(2);
        }
        if (!p) {
          res.push({ type, pattern: splitPat, re: /(?!)/
          });
          continue;
        }
        let components = p.split('/');
        if (!anchored && components.length === 1 && components[0] !== '**') {
          components = ['**', components[0]];
        }
        res.push({ type, pattern: splitPat, re: makeRe(components, directoryOnly) });
      }
      return res;
    }
    this.filters = re(this.filters);
  }
  ignores(str) {
    let ignored = false;
    for (const filter of this.filters) {
      if (filter.re.test(str)) {
        ignored = filter.type == '-' ? filter : null;
      }
    }
    return ignored;
  }
}

module.exports = Filter;
