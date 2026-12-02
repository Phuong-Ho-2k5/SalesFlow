import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';

test('every saved Postman script parses after JSON unescaping', async () => {
  for (const filename of ['tests/api/m3.postman_collection.json','tests/api/m4.postman_collection.json','tests/api/m5.postman_collection.json']) {
    const collection=JSON.parse(await readFile(filename,'utf8'));
    function inspect(node) {
      for(const event of node.event??[]) assert.doesNotThrow(()=>new Script(event.script.exec.join('\n')),`${filename}: ${node.name??'collection'} ${event.listen}`);
      for(const item of node.item??[])inspect(item);
    }
    inspect(collection);
  }
});
