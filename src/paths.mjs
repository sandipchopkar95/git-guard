// Path patterns used by sharedPaths / notShared:
//   "src/utils/"      a folder and everything in it
//   "package.json"    one file
//   "src/*/steps/"    * = any name within one folder level, ** = any number of levels, ? = one character

function globToRegex(pattern) {
    let re = '';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*' && pattern[i + 1] === '*') {
            if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
        } else if (c === '*') {
            re += '[^/]*';
        } else if (c === '?') {
            re += '[^/]';
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    return new RegExp(`^${re}$`);
}

export function matchPath(file, pattern) {
    const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
    const f = file.replace(/\\/g, '/');
    const folder = p.endsWith('/');
    if (!/[*?]/.test(p)) return folder ? f.startsWith(p) : f === p;
    return globToRegex(folder ? `${p}**` : p).test(f);
}

export function isShared(file, cfg) {
    return cfg.sharedPaths.some((p) => matchPath(file, p)) && !cfg.notShared.some((p) => matchPath(file, p));
}
