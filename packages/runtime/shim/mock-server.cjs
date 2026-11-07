'use strict';
/**
 * Stand-in for third-party APIs during a guarded boot. The shim sends every outbound HTTP(S)
 * request here (original host in `x-codelens-host`); this answers with a canned success that
 * looks like the real service's reply, and records the call. No dependencies.
 *
 *   node mock-server.cjs          (CODELENS_MOCK_PORT, CODELENS_MOCK_LOG)
 */
const http = require('http');
const fs = require('fs');

const PORT = Number(process.env.CODELENS_MOCK_PORT || 47999);
const LOG = process.env.CODELENS_MOCK_LOG || '/tmp/.codelens-mocks.log';
let seq = 0;
const id = (prefix) => prefix + 'codelens' + String(++seq).padStart(6, '0');

/** Service name from the host, for the report. */
function serviceOf(host) {
  const h = host.toLowerCase();
  const known = [
    ['stripe', /stripe\.com$/],
    ['openai', /openai\.com$/],
    ['anthropic', /anthropic\.com$/],
    ['gemini', /generativelanguage\.googleapis\.com$/],
    ['cloudinary', /cloudinary\.com$/],
    ['sendgrid', /sendgrid\.(com|net)$/],
    ['mailgun', /mailgun\.(net|org)$/],
    ['twilio', /twilio\.com$/],
    ['razorpay', /razorpay\.com$/],
    ['paypal', /paypal\.com$/],
    ['firebase', /(firebaseio|googleapis)\.com$/],
    ['aws', /amazonaws\.com$/],
    ['github', /github\.com$/],
    ['google', /google\.com$/],
  ];
  for (const [name, re] of known) if (re.test(h.replace(/:\d+$/, ''))) return name;
  return 'other';
}

function stripeBody(path, method) {
  const seg = path.replace(/^\/v1\//, '').split(/[/?]/);
  const resource = seg[0] || 'object';
  const object = resource
    .replace(/ies$/, 'y')
    .replace(/s$/, '')
    .replace(/^checkout$/, 'checkout.session');
  const list = method === 'GET' && seg.length === 1;
  if (list) return { object: 'list', data: [], has_more: false, url: '/v1/' + resource };
  return {
    id: id(object.slice(0, 3) + '_'),
    object: object,
    status: 'succeeded',
    paid: true,
    livemode: false,
    amount: 1000,
    currency: 'usd',
    client_secret: id('secret_'),
    url: 'https://example.com/codelens-mock-checkout',
    created: Math.floor(Date.now() / 1000),
  };
}

function openaiBody(path) {
  if (/embeddings/.test(path))
    return { object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0, 0, 0] }] };
  if (/images/.test(path)) return { created: 0, data: [{ url: 'https://example.com/mock.png' }] };
  const text = 'This is a mocked AI response from CodeLens.';
  return {
    id: id('chatcmpl-'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'mock',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
        text: text,
      },
    ],
    output_text: text,
    content: [{ type: 'text', text: text }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function cloudinaryBody() {
  const publicId = id('codelens/');
  return {
    public_id: publicId,
    version: 1,
    format: 'jpg',
    resource_type: 'image',
    secure_url: 'https://res.cloudinary.com/demo/image/upload/' + publicId + '.jpg',
    url: 'http://res.cloudinary.com/demo/image/upload/' + publicId + '.jpg',
    width: 1,
    height: 1,
    bytes: 1,
    result: 'ok',
  };
}

function bodyFor(service, path, method) {
  switch (service) {
    case 'stripe':
      return stripeBody(path, method);
    case 'openai':
    case 'anthropic':
    case 'gemini':
      return openaiBody(path);
    case 'cloudinary':
      return cloudinaryBody();
    case 'sendgrid':
    case 'mailgun':
      return { id: id('msg_'), message: 'Queued. Thank you.' };
    case 'twilio':
      return { sid: id('SM'), status: 'queued' };
    case 'razorpay':
      return { id: id('order_'), entity: 'order', status: 'created', amount: 1000 };
    default:
      return { success: true, ok: true, id: id('mock_'), data: [] };
  }
}

http
  .createServer((req, res) => {
    const host = String(req.headers['x-codelens-host'] || req.headers.host || 'unknown');
    const service = serviceOf(host);
    const path = req.url || '/';
    req.resume();
    req.on('end', () => {
      try {
        fs.appendFileSync(
          LOG,
          JSON.stringify({
            t: Date.now(),
            service: service,
            host: host.replace(/:\d+$/, ''),
            method: req.method,
            // Query strings can hold keys; keep the path only.
            path: path.replace(/\?.*$/, '').slice(0, 200),
          }) + '\n',
        );
      } catch (e) {}
      const body = JSON.stringify(bodyFor(service, path, req.method));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-codelens-mock': '1',
      });
      res.end(body);
    });
  })
  .listen(PORT, '127.0.0.1');
