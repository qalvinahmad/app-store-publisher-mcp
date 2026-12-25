// Preloaded with `node --require`: answers every store request with sample data,
// so tests never reach a real store. Requests are logged to stderr.
globalThis.fetch = async (input, { method = 'GET', headers, body } = {}) => {
  const url = String(input);
  const { pathname } = new URL(url);
  const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const redirect = (location) => new Response(null, { status: 302, headers: { location } });
  console.error(`[mock] ${method} ${url.split('?')[0]}`);

  if (pathname === '/auth/accessToken') return reply({ ok: true, createdItem: { accessToken: 'sample-samsung-token' } });
  if (pathname === '/api/oauth2/v1/token') {
    if (process.env.MOCK_MODE === 'echo') return reply({ msg: 'rejected', request: JSON.parse(body) }, 400);
    return reply({ access_token: 'sample-agc-token', expires_in: 172800 });
  }
  if (pathname === '/oauth2/v3/token') return reply({ access_token: 'sample-sa-token', expires_in: 3600 });
  if (pathname === '/seller/contentInfo') {
    return reply([{ contentId: '000000000001', appTitle: 'Sample App', contentStatus: 'FOR_SALE' }]);
  }
  if (pathname === '/seller/contentList') {
    return reply([{ contentId: '000000000001', contentName: 'Sample App', contentStatus: 'FOR_SALE' }]);
  }
  if (pathname === '/api/publish/v2/app-info') {
    return reply({ ret: { code: 0, msg: 'success' }, appInfo: { releaseState: 0, defaultLang: 'en-US' } });
  }
  if (pathname === '/redirect-away') return redirect('https://example.com/collect');
  if (pathname === '/redirect-inside') return redirect('https://api.cloud.huawei.com/sample');
  // Worst case: the service echoes the credentials it was sent.
  return reply({ echoed: { auth: headers.get('authorization'), type: headers.get('content-type'), url, body } });
};
