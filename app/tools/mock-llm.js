'use strict';

// Tiny OpenAI-compatible mock used only by the v0.1 smoke test.
// It records whether the request contained a viewport screenshot, then streams a canned answer.

const http = require('node:http');

const PORT = Number(process.env.MOCK_LLM_PORT || 8799);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  if (req.method !== 'POST' || !req.url.includes('/chat/completions')) {
    res.writeHead(404, CORS);
    res.end('not found');
    return;
  }
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    const messages = (body && body.messages) || [];
    const last = messages[messages.length - 1] || {};
    const parts = Array.isArray(last.content) ? last.content : [];
    const imagePart = parts.find((p) => p.type === 'image_url');
    const textPart = parts.find((p) => p.type === 'text');
    console.log('[mock-llm] request', JSON.stringify({
      model: body && body.model,
      messages: messages.length,
      hasImage: Boolean(imagePart),
      imageBytes: imagePart ? String(imagePart.image_url.url).length : 0,
      textChars: textPart ? textPart.text.length : String(last.content || '').length,
    }));

    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const answer = '这是演示回答（来自本地 mock 模型，用于验证「提问时附带当前画面」的链路）。\n\n'
      + '从画面看，左侧英文页和右侧中文页是同一份案例的对照版本。你引用的这段话在做一个「先承认估值偏贵、再用协同效应解释为什么仍可接受」的论证：\n'
      + '1. 当前 11.5 倍是按协同前 EBITDA 算的，单看确实贵；\n'
      + '2. 管理层用 60 亿美元成本协同把倍数压到 7.5 倍；\n'
      + '3. 所以结论成立的前提是协同兑现，否则交易就是买贵了。\n\n'
      + '这正是面试里常见的「条件式论证」：把结论挂在一个可验证的假设上。';

    const chunks = answer.match(/[\s\S]{1,24}/g) || [answer];
    let i = 0;
    const tick = () => {
      if (i >= chunks.length) {
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const payload = { id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: chunks[i] } }] };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      i++;
      setTimeout(tick, 18);
    };
    tick();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('[mock-llm] listening on', PORT);
});