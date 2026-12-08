const test = require('node:test');
const assert = require('node:assert');
const { fromPg, fromMysql, runAll, tooLarge, pgTypes } = require('../db-query');

test('says which columns came back and how many rows were touched', () => {
    assert.deepStrictEqual(fromPg({ rows: [], fields: [{ name: 'id' }], rowCount: 0 }), { rows: [], columns: ['id'], affected: null });
    assert.deepStrictEqual(fromPg({ rows: [], fields: [], rowCount: 3 }), { rows: [], columns: [], affected: 3 });
    assert.deepStrictEqual(fromMysql([[{ id: 1 }], [{ name: 'id' }]]), { rows: [{ id: 1 }], columns: ['id'], affected: null });
    assert.strictEqual(fromMysql([{ affectedRows: 2 }, undefined]).affected, 2);
});

test('several Postgres statements in one query answer with the last one', () => {
    const answer = fromPg([{ rows: [], fields: [], rowCount: 5 }, { rows: [{ n: 1 }], fields: [{ name: 'n' }], rowCount: 1 }]);
    assert.deepStrictEqual(answer, { rows: [{ n: 1 }], columns: ['n'], affected: null });
});

test('several statements share a transaction and name the one that failed', async () => {
    const ran = [];
    const run = async (sql) => { ran.push(sql); if (sql === 'bad') throw new Error('no such table'); return { rows: [], columns: [], affected: 1 }; };
    await runAll(['a', 'b'], run);
    assert.deepStrictEqual(ran.splice(0), ['START TRANSACTION', 'a', 'b', 'COMMIT']);
    await assert.rejects(runAll(['a', 'bad', 'c'], run), /Statement 2 of 3: no such table/);
    assert.deepStrictEqual(ran, ['START TRANSACTION', 'a', 'bad', 'ROLLBACK']);
});

test('dates of Postgres stay text', () => {
    assert.strictEqual(pgTypes.getTypeParser(1082, 'text')('2026-12-09'), '2026-12-09');
    assert.strictEqual(pgTypes.getTypeParser(23, 'text')('7'), 7);
});

test('an answer that would close the socket is refused', () => {
    assert.strictEqual(tooLarge([{ a: 'x'.repeat(1000) }]), false);
    assert.strictEqual(tooLarge([{ a: 'x'.repeat(950 * 1024) }]), true);
});
