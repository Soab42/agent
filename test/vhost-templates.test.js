const test = require('node:test');
const assert = require('node:assert');
const { phpLocationBlocks } = require('../vhost-templates');

test('php-fpm gets the resolved release path, not the current symlink', () => {
    const block = phpLocationBlocks('/run/php/php8.3-fpm.sock');
    // Must come after the include so it overrides the snippet's $document_root value.
    const include = block.indexOf('include snippets/fastcgi-php.conf');
    const script = block.indexOf('fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;');
    const docRoot = block.indexOf('fastcgi_param DOCUMENT_ROOT $realpath_root;');
    assert.ok(include >= 0 && script > include && docRoot > include);
});
