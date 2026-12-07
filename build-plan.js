/**
 * Pure decisions for the install/build phase of a deploy, kept out of
 * executor.js so they can be exercised without a socket, a repo or a shell.
 */

/**
 * What a deploy should run between "files are in the release dir" and the
 * `current` symlink switch.
 *
 * Returns:
 *   install   — run installDependencies() for the project dir
 *   buildCmd  — an explicit command to run, or null
 *   useDefaultBuild — fall back to the framework's default build (only
 *                     meaningful for non-static, non-docker sites)
 *   note      — a log line explaining a skipped step, or null
 *
 * A STATIC site is served by Nginx straight from the release, so it has no
 * install or build by default — an HTML-only repo has no package.json and
 * `npm install` would fail on it. An explicit build command (a static site
 * generator) still runs; dependencies are installed for it only when there is
 * a package.json to install from.
 */
function planBuildSteps({ isStatic, isDocker, buildCmd, hasPackageJson }) {
    const explicitBuild = typeof buildCmd === 'string' && buildCmd.trim() ? buildCmd : null;

    if (isDocker) {
        return {
            install: false,
            buildCmd: explicitBuild,
            useDefaultBuild: false,
            note: '🐳 Docker site — install/build happens inside the image.',
        };
    }

    if (isStatic) {
        if (!explicitBuild) {
            return {
                install: false,
                buildCmd: null,
                useDefaultBuild: false,
                note: '🌐 Static site — skipping install/build.',
            };
        }
        return {
            install: !!hasPackageJson,
            buildCmd: explicitBuild,
            useDefaultBuild: false,
            note: hasPackageJson
                ? '🌐 Static site — running the configured build command.'
                : '🌐 Static site — no package.json, skipping install; running the configured build command.',
        };
    }

    return { install: true, buildCmd: explicitBuild, useDefaultBuild: !explicitBuild, note: null };
}

/** The build a framework gets when the site has no build_cmd of its own. */
function defaultBuildCmd(framework, pkgManager) {
    if (['NEXTJS', 'NESTJS', 'REACT_SPA'].includes(framework)) {
        return pkgManager === 'pnpm' ? 'pnpm build' : 'npm run build';
    }
    if (framework === 'MCP_SERVER') {
        // Python (pip/uv) has no build step; a TS server usually compiles.
        if (pkgManager === 'pnpm') return 'pnpm run --if-present build';
        if (pkgManager === 'npm' || pkgManager === 'yarn') return 'npm run build --if-present';
        return null;
    }
    if (framework === 'LARAVEL') {
        // Laravel's "build" is the artisan warm-up. migrate runs first so
        // the cached config can't outlive a schema it doesn't match.
        // storage:link is parenthesised so its "already exists" failure
        // is tolerated without also swallowing a failed migrate — `&&`
        // and `||` are left-associative, so a bare trailing `|| true`
        // would mask an error anywhere earlier in the chain.
        return 'php artisan migrate --force'
            + ' && php artisan config:cache && php artisan route:cache && php artisan view:cache'
            + ' && (php artisan storage:link || true)';
    }
    return null;
}

module.exports = { planBuildSteps, defaultBuildCmd };
