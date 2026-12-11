import { describe, expect, it } from 'vitest';
import { parseImbrokeLink } from '../index';

describe('imbrokeaf:// 深連結', () => {
  it('認得 pending（大小寫、斜線、查詢字串都不影響，查詢內容一律忽略）', () => {
    for (const u of ['imbrokeaf://pending', 'IMBROKEAF://Pending', 'imbrokeaf://pending/', 'imbrokeaf:///pending', ' imbrokeaf://pending ', 'imbrokeaf://pending?token=abc&amount=999', 'imbrokeaf://pending#x']) {
      expect(parseImbrokeLink(u)).toBe('pending');
    }
  });
  it('不認得或格式不對就是 null（不丟錯）', () => {
    for (const u of ['imbrokeaf://', 'imbrokeaf://confirm', 'imbrokeaf://pending/extra', 'imbrokeaf:pending', 'myledger://pending', 'https://x/pending', '', 'x'.repeat(400), null, undefined, 42, {}]) {
      expect(parseImbrokeLink(u)).toBeNull();
    }
  });
});
