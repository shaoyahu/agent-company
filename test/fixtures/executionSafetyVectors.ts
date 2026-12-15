export interface PathRedactionVector {
  input: string;
  expected: string;
}

export const PATH_REDACTION_VECTORS: readonly PathRedactionVector[] = [
  {
    input: 'cwd:/Users/alice/repo/src/index.ts',
    expected: 'cwd:[本机路径已隐藏]',
  },
  {
    input: 'cwd=/Users/alice/repo/src/index.ts',
    expected: 'cwd=[本机路径已隐藏]',
  },
  {
    input: '读取(/Users/alice/repo/a.ts),然后检查=/opt/app/b.ts',
    expected: '读取([本机路径已隐藏]),然后检查=[本机路径已隐藏]',
  },
  {
    input: '文件"/Users/alice/repo/a.ts",备用:/tmp/b.ts',
    expected: '文件"[本机路径已隐藏]",备用:[本机路径已隐藏]',
  },
  {
    input: 'cwd:C:\\Users\\alice\\repo\\src\\index.ts',
    expected: 'cwd:[本机路径已隐藏]',
  },
  {
    input: '读取("C:\\Users\\alice\\repo\\a.ts"),备用=D:\\work\\b.ts',
    expected: '读取("[本机路径已隐藏]"),备用=[本机路径已隐藏]',
  },
  {
    input: '打开 file:///Users/alice/repo/a.ts,再打开 file:///C:/Users/alice/repo/b.ts',
    expected: '打开 [本机路径已隐藏],再打开 [本机路径已隐藏]',
  },
  {
    input: '请求 https://example.com/api/files/a.ts?next=/public/path',
    expected: '请求 https://example.com/api/files/a.ts?next=/public/path',
  },
];
