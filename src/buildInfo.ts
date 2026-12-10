/**
 * 打包資訊。GitHub Actions 打包時會整個覆寫這個檔案（見 .github/workflows/build-sidestore-ipa.yml），
 * 本機開發時就是下面的預設值。
 */
export const BUILD_INFO = {
  version: 'dev',
  build: '本機',
  commit: '',
  builtAt: '',
};
