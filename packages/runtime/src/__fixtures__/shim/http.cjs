// Calls third-party APIs at startup, the ways projects usually do.
const https = require('https');
https
  .get('https://api.stripe.com/v1/charges/ch_1', (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', async () => {
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: 'x' }),
      });
      const ai = await r.json();
      console.log(
        JSON.stringify({ stripe: JSON.parse(body).object, ai: ai.choices[0].message.content }),
      );
    });
  })
  .on('error', (e) => console.log('error', e.message));
