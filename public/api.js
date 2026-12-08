let token, lanSession=false;
export async function initSession() {
  const response=await fetch('/api/session');
  if (!response.ok) throw new Error('服务已重启，请刷新页面');
  const data=await response.json();
  token=data.token;
  lanSession=Boolean(data.lan);   // 局域网访问：需要提供退出登录
}
export function isLanSession() { return lanSession; }
export function authHeaders() { return {'x-library-token':token}; }
export async function api(path,method='GET',body) {
  const headers=method === 'GET' ? {} : authHeaders();
  if (body !== undefined && !(body instanceof Blob)) { headers['Content-Type']='application/json'; body=JSON.stringify(body); }
  const response=await fetch(path,{method,headers,body});
  const result=await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '操作未完成'),{status:response.status});
  return result;
}
