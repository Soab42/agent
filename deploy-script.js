'use strict';

const { execFileSync } = require('child_process');

/**
 * `-e` stops the script at the first command that fails. Without it only the
 * last command counts, and that is usually an `echo`: a failed build went live
 * and was reported as a success. A script can still allow a failure with
 * `|| true`, or switch this off with `set +e`.
 */
const RUN_DEPLOY_SCRIPT = 'bash -e deploy.sh';

/**
 * Two things that never stopped a deploy before `-e` and should not start to:
 * - Every Node site starts with `pnpm run build`, also one without a build
 *   script, such as a plain Express app. `--if-present` only skips a missing
 *   script; a build that fails still fails.
 * - Windows line ends, which turn an empty line into an unknown command.
 */
function prepareDeployScript(script, { rebuild = false } = {}) {
    const text = script
        .replace(/\r\n/g, '\n')
        .replace(/^([ \t]*pnpm run) build[ \t]*$/gm, '$1 --if-present build');
    return rebuild ? `${NO_PULL}\n${text}` : text;
}

/**
 * A rebuild checks out the commit of an old release. The `git pull` that most
 * scripts start with would bring in the newest code again, which is often what
 * the rollback is meant to get away from.
 */
const NO_PULL = 'git() { if [ "$1" = pull ]; then echo "Skipped git pull: this rebuilds an older release."; else command git "$@"; fi; }';

/** A script can also move on in other ways, such as `git reset --hard origin/main`. */
function assertStillAt(releaseDir, commit) {
    const now = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: releaseDir, encoding: 'utf8' }).trim();
    if (now === commit) return;
    throw new Error(`The deploy script changed the code from commit ${commit.slice(0, 8)} to ${now.slice(0, 8)}, so the old release was not rebuilt and did not go live.`);
}

module.exports = { RUN_DEPLOY_SCRIPT, prepareDeployScript, assertStillAt };
