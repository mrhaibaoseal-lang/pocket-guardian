/**
 * imbrokeaf:// 深連結。只負責導航：不帶 token、不帶資料，也不會觸發確認、入帳或刪除。
 * 目前只認 imbrokeaf://pending（打開總覽的「AI 送來 N 筆待確認」區）。
 * 不認得、格式不對、或其他 scheme 都回傳 null，呼叫端就當作沒這回事（App 照常開首頁）。
 */
export type ImbrokeLinkRoute = 'pending';

export function parseImbrokeLink(rawUrl: unknown): ImbrokeLinkRoute | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > 300) return null;
  const m = rawUrl.trim().match(/^imbrokeaf:\/\/\/?([^?#]*)/i);
  if (!m) return null;
  const path = m[1].replace(/^\/+|\/+$/g, '').toLowerCase();
  return path === 'pending' ? 'pending' : null;
}
