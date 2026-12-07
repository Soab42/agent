'use strict';

// Run with: cd agent && npm test   (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const { planBuildSteps, defaultBuildCmd } = require('../build-plan');
const { generateNginxConfig } = require('../nginx');

test('STATIC without build_cmd skips install and build', () => {
    for (const hasPackageJson of [false, true]) {
        const plan = planBuildSteps({ isStatic: true, isDocker: false, buildCmd: '', hasPackageJson });
        assert.equal(plan.install, false);
        assert.equal(plan.buildCmd, null);
        assert.equal(plan.useDefaultBuild, false);
        assert.match(plan.note, /Static site — skipping install\/build/);
    }
    const nullCmd = planBuildSteps({ isStatic: true, isDocker: false, buildCmd: null, hasPackageJson: false });
    assert.equal(nullCmd.install, false);
    assert.equal(nullCmd.buildCmd, null);
    const blank = planBuildSteps({ isStatic: true, isDocker: false, buildCmd: '   ', hasPackageJson: true });
    assert.equal(blank.install, false);
    assert.equal(blank.buildCmd, null);
});

test('STATIC with build_cmd runs it, installing only when package.json exists', () => {
    const withPkg = planBuildSteps({ isStatic: true, isDocker: false, buildCmd: 'npx eleventy', hasPackageJson: true });
    assert.equal(withPkg.install, true);
    assert.equal(withPkg.buildCmd, 'npx eleventy');
    assert.equal(withPkg.useDefaultBuild, false);

    const noPkg = planBuildSteps({ isStatic: true, isDocker: false, buildCmd: 'hugo --minify', hasPackageJson: false });
    assert.equal(noPkg.install, false);
    assert.equal(noPkg.buildCmd, 'hugo --minify');
    assert.match(noPkg.note, /no package\.json/);
});

test('non-static sites keep install + explicit or default build', () => {
    const explicit = planBuildSteps({ isStatic: false, isDocker: false, buildCmd: 'pnpm build:prod' });
    assert.equal(explicit.install, true);
    assert.equal(explicit.buildCmd, 'pnpm build:prod');
    assert.equal(explicit.useDefaultBuild, false);

    const dflt = planBuildSteps({ isStatic: false, isDocker: false, buildCmd: null });
    assert.equal(dflt.install, true);
    assert.equal(dflt.useDefaultBuild, true);

    const docker = planBuildSteps({ isStatic: false, isDocker: true, buildCmd: null });
    assert.equal(docker.install, false);
    assert.equal(docker.useDefaultBuild, false);
});

test('defaultBuildCmd has no default for STATIC', () => {
    assert.equal(defaultBuildCmd('STATIC', 'pnpm'), null);
    assert.equal(defaultBuildCmd('NEXTJS', 'pnpm'), 'pnpm build');
    assert.equal(defaultBuildCmd('REACT_SPA', 'npm'), 'npm run build');
    assert.match(defaultBuildCmd('LARAVEL', null), /^php artisan migrate --force/);
});

test('STATIC nginx config serves current/<root> and denies dotfiles', () => {
    const conf = generateNginxConfig({
        site_name: 'docs', framework: 'STATIC', port: 3501, domain: 'docs.example.com',
        base_path: '/home/proplay/proplay/docs.example.com', root_folder: '/public',
    });
    assert.match(conf, /root \/home\/proplay\/proplay\/docs\.example\.com\/current\/public;/);
    assert.ok(conf.includes('location ~ /\\.(?!well-known/) {'), 'dotfile deny block present');
    assert.doesNotMatch(conf, /proxy_pass/);

    const noRoot = generateNginxConfig({
        site_name: 'docs', framework: 'STATIC', port: 3501, domain: 'docs.example.com',
        base_path: '/home/proplay/proplay/docs.example.com',
    });
    assert.match(noRoot, /root \/home\/proplay\/proplay\/docs\.example\.com\/current;/);
});
