// Node's server-side Request preserves Host; browser request guards strip it.
// This only affects guest-visible metadata, never native network permissions.
export function createNodeRequest(NativeRequest, NativeHeaders) {
  if (new NativeRequest('http://request.invalid/', { headers: { host: 'request.invalid' } }).headers.has('host')) return NativeRequest;
  return class Request extends NativeRequest {
    static [Symbol.hasInstance](value) { return value instanceof NativeRequest; }
    #nodeHeaders;
    constructor(input, init) {
      const headers = new NativeHeaders(init?.headers ?? (input instanceof NativeRequest ? input.headers : undefined));
      super(input, init);
      this.#nodeHeaders = headers;
      // Preserve body-derived defaults (including multipart boundaries) while
      // retaining caller headers that a browser Request guard removed.
      for (const [name, value] of super.headers) if (!headers.has(name)) headers.set(name, value);
    }
    get headers() { return this.#nodeHeaders; }
    clone() { return new Request(super.clone(), { headers: this.#nodeHeaders }); }
  };
}

export function createNodeResponse(NativeResponse, NativeHeaders) {
  if (new NativeResponse(null, { headers: { 'set-cookie': 'synthetic=1' } }).headers.has('set-cookie')) return NativeResponse;
  return class Response extends NativeResponse {
    static [Symbol.hasInstance](value) { return value instanceof NativeResponse; }
    #nodeHeaders;
    constructor(body, init) {
      const headers = new NativeHeaders(init?.headers);
      super(body, init);
      this.#nodeHeaders = headers;
      for (const [name, value] of super.headers) if (!headers.has(name)) headers.set(name, value);
    }
    get headers() { return this.#nodeHeaders; }
    clone() { const copy = super.clone(); return new Response(copy.body, { status: copy.status, statusText: copy.statusText, headers: this.#nodeHeaders }); }
    static json(data, init) {
      const result = NativeResponse.json(data, init);
      const headers = new NativeHeaders(init?.headers);
      for (const [name, value] of result.headers) if (!headers.has(name)) headers.set(name, value);
      return new Response(result.body, { ...init, headers });
    }
  };
}
