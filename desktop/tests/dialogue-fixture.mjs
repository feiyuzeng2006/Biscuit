// Synthetic loopback only: no credentials, remote host, or provider SDK mock.
import http from 'node:http';
export async function dialogueFixture(reply, get, post) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && get) {
      const result = get(req.url, req.headers);
      res.writeHead(result ? 200 : 401, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(result || { error: 'invalid test credential' }));
      return;
    }
    if (req.method !== 'POST' || (!post && !req.url.endsWith('/chat/completions'))) {
      res.writeHead(404); res.end(); return;
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const payload=JSON.parse(raw);
    if (!req.url.endsWith('/chat/completions')) {
      const result = await post(req.url, payload);
      res.writeHead(result ? 200 : 404, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(result ?? {}));
      return;
    }
    requests.push(payload);
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    if (reply) {
      const { calls, text } = reply(requests.length, payload);
      const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        id:'offline', object:'chat.completion.chunk', created:0, model:'offline',
        choices:[{index:0,delta,finish_reason}],
        ...(finish_reason ? {usage:{prompt_tokens:24,completion_tokens:12,total_tokens:36}} : {}),
      }) + '\n\n');
      if (text) chunk({content: text});
      if (calls) chunk({tool_calls: calls.map(([name, args], index) => ({
        index, id: 'tool_' + requests.length + '_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
      }))});
      chunk({}, calls ? 'tool_calls' : 'stop');
      res.end('data: [DONE]\n\n');
      return;
    }
    const text = `GUI reply ${requests.length} 中文 😀 𠮷`;
    for (const content of [text.slice(0, 12), text.slice(12)]) {
      res.write(`data: ${JSON.stringify({id:'synthetic',object:'chat.completion.chunk',created:0,model:'offline',choices:[{index:0,delta:{content},finish_reason:null}]})}\n\n`);
    }
    res.end(`data: ${JSON.stringify({id:'synthetic',object:'chat.completion.chunk',created:0,model:'offline',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {url:`http://127.0.0.1:${server.address().port}/v1`, requests,
    close:() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })};
}
