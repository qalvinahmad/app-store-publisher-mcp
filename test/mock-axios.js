// Preloaded with `node --require`: answers every store request with sample data,
// so tests never reach a real store. Requests are logged to stderr.
const axios = require('axios');

axios.defaults.adapter = async (config) => {
  const url = axios.getUri(config);
  const reply = (data, status = 200) => {
    const response = { data, status, statusText: '', headers: {}, config, request: {} };
    if (status >= 400) throw new axios.AxiosError(`Request failed with status code ${status}`, 'ERR', config, {}, response);
    return response;
  };
  console.error(`[mock] ${config.method.toUpperCase()} ${url.split('?')[0]}`);

  if (url.endsWith('/auth/accessToken')) return reply({ ok: true, createdItem: { accessToken: 'sample-samsung-token' } });
  if (url.endsWith('/api/oauth2/v1/token')) {
    if (process.env.MOCK_MODE === 'echo') return reply({ msg: 'rejected', request: JSON.parse(config.data) }, 400);
    return reply({ access_token: 'sample-agc-token', expires_in: 172800 });
  }
  if (url.endsWith('/oauth2/v3/token')) return reply({ access_token: 'sample-sa-token', expires_in: 3600 });
  if (url.includes('/seller/contentInfo')) {
    return reply([{ contentId: '000000000001', appTitle: 'Sample App', contentStatus: 'FOR_SALE' }]);
  }
  if (url.includes('/seller/contentList')) {
    return reply([{ contentId: '000000000001', contentName: 'Sample App', contentStatus: 'FOR_SALE' }]);
  }
  if (url.includes('/api/publish/v2/app-info')) {
    return reply({ ret: { code: 0, msg: 'success' }, appInfo: { releaseState: 0, defaultLang: 'en-US' } });
  }
  // Worst case: the service echoes the credentials it was sent.
  return reply({ echoed: { auth: String(config.headers.Authorization), url } });
};
