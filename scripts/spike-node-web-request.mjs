import assert from 'node:assert/strict';
import { createNodeRequest, createNodeResponse } from '../packages/runtime/node/web-request.js';

assert.equal(createNodeRequest(Request, Headers), Request);
class RestrictedRequest extends Request {
  constructor(input, init) { super(input, init); super.headers.delete('host'); }
}
const NodeRequest = createNodeRequest(RestrictedRequest, Headers);
const request = new NodeRequest('http://request.invalid/', { headers: { host: 'app.invalid', 'x-test': 'yes' } });
assert.equal(request.headers.get('host'), 'app.invalid');
assert.equal(new NodeRequest(request).headers.get('host'), 'app.invalid');
assert.equal(request.clone().headers.get('host'), 'app.invalid');
const clone = request.clone();
clone.headers.set('host', 'other.invalid');
assert.equal(request.headers.get('host'), 'app.invalid');
assert.equal(request.method, 'GET');
assert.equal(new RestrictedRequest('http://request.invalid/') instanceof NodeRequest, true);
// Real Node is the oracle for body-generated headers. RestrictedRequest forces
// the browser fallback even though the Node host itself preserves Host.
for (const body of [
  () => 'body 中文🌙',
  () => new URLSearchParams({ query: 'hello world' }),
  () => new Blob(['blob body'], { type: 'application/x-vivari-test' }),
]) {
  const native = new Request('http://request.invalid/', { method: 'POST', body: body() });
  const patched = new NodeRequest('http://request.invalid/', { method: 'POST',
    headers: { host: 'app.invalid' }, body: body() });
  assert.equal(patched.headers.get('host'), 'app.invalid');
  assert.equal(patched.headers.get('content-type'), native.headers.get('content-type'));
  const copy = patched.clone();
  assert.equal(copy.headers.get('content-type'), patched.headers.get('content-type'));
  assert.equal(await copy.text(), await native.text());
  assert.equal(await patched.text(), await new Request('http://request.invalid/', { method: 'POST', body: body() }).text());
}
const explicit = new NodeRequest('http://request.invalid/', { method: 'POST', body: 'text',
  headers: { host: 'app.invalid', 'content-type': 'application/x-explicit' } });
assert.equal(explicit.headers.get('content-type'), new Request('http://request.invalid/', {
  method: 'POST', body: 'text', headers: { 'content-type': 'application/x-explicit' },
}).headers.get('content-type'));
await explicit.text();

const form = () => { const value = new FormData(); value.append('message', 'form 中文🌙'); return value; };
for (const Constructor of [Request, NodeRequest]) {
  const value = new Constructor('http://request.invalid/', { method: 'POST',
    headers: { host: 'app.invalid' }, body: form() });
  assert.match(value.headers.get('content-type'), /^multipart\/form-data; boundary=.+/);
  // Rebuild from the PUBLIC headers and bytes: this catches a missing/mismatched
  // generated boundary instead of only exercising the native internal headers.
  const wire = new Request(value.url, { method: value.method, headers: value.headers, body: await value.arrayBuffer() });
  assert.equal((await wire.formData()).get('message'), 'form 中文🌙');
}
console.log('PASS: guest Node Request preserves headers without changing a conforming host');
console.log('PASS: fallback Request keeps Node body Content-Type defaults and multipart boundaries');

class RestrictedResponse extends Response {
  constructor(body, init) { super(body, init); super.headers.delete('set-cookie'); }
}
const NodeResponse = createNodeResponse(RestrictedResponse, Headers);
const response = new NodeResponse('ok', { status: 303, headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['location', './']] });
assert.deepEqual(response.headers.getSetCookie(), ['a=1', 'b=2']);
assert.deepEqual(response.clone().headers.getSetCookie(), ['a=1', 'b=2']);
assert.equal(response.status, 303);
assert.equal(new RestrictedResponse('native') instanceof NodeResponse, true);
assert.equal(await response.text(), 'ok');
assert.equal(NodeResponse.json({ ok: true }, { headers: { 'set-cookie': 'a=1' } }).headers.get('set-cookie'), 'a=1');
assert.equal(createNodeResponse(Response, Headers), Response);
console.log('PASS: guest Node Response preserves server cookies, including clone and JSON helpers');
