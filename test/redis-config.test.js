'use strict';

process.env.ENCRYPTION_KEY = 'k';
process.env.AGENT_TOKEN = 't';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { encrypt, decrypt } = require('../crypto-utils');
const { handleRedisConfig } = require('../redis-config');
const { NEEDS_REINSTALL } = require('../root-helper');

async function send(action, payload, run) {
    let answer;
    await handleRedisConfig({ task_id: 't', action, payload }, { emit: (event, data) => (answer = data) }, run);
    return answer;
}

test('replaces the file and answers with what is there now, encrypted', async () => {
    let file = 'port 6379\n';
    const run = async ([action, sha], input) => {
        if (action === 'read') return file;
        assert.equal(sha, 'abc');
        file = input;
        return 'running\n';
    };
    const answer = await send('REDIS_CONFIG_SAVE', { contentEnc: encrypt('requirepass s3cret\n'), sha256: 'abc' }, run);
    assert.equal(decrypt(answer.data.contentEnc), 'requirepass s3cret\n');
    assert.equal(answer.data.state, 'running');
    assert.doesNotMatch(JSON.stringify(answer), /s3cret/);
});

test('says which kind of failure it was, and encrypts the line Redis quotes', async () => {
    const failWith = (message, exitCode) => send('REDIS_CONFIG_GET', {}, async () => { throw Object.assign(new Error(message), { exitCode }); });
    const refused = await failWith(">>> 'requirepass s3cret oops'", 5);
    assert.equal(refused.data.code, 'REFUSED');
    assert.match(decrypt(refused.data.messageEnc), /s3cret/);
    assert.doesNotMatch(JSON.stringify(refused), /s3cret/);
    assert.equal((await failWith('x', 4)).data.code, 'CHANGED');
    assert.equal((await failWith('x', 3)).data.code, 'NOT_INSTALLED');
    assert.equal((await failWith(NEEDS_REINSTALL)).data.code, 'AGENT_REINSTALL');
});

test('the helper belongs to root and is the only thing sudo allows', () => {
    const script = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');
    assert.match(script, /Cmnd_Alias PROPLAY_REDIS = \$REDIS_HELPER\n/);
    assert.match(script, /sudo chown root:root "\$REDIS_HELPER"/);
});
